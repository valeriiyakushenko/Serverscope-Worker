// Pure anomaly rules, kept free of DB imports so they can be tested against the reference numbers.
// Spec: sofia/block2-spec.md, section 3; reference code: sofia/block2.py (point_rules, robust_z, spike_flags).

export type FlagClass = 'hard' | 'soft' | 'info'
export type Rule = 'cap' | 'flat' | 'bots' | 'spike_up' | 'drop' | 'game_anomaly'

export const RULE_CLASS: Record<Rule, FlagClass> = {
  cap: 'hard', flat: 'hard', bots: 'soft', spike_up: 'soft', drop: 'info', game_anomaly: 'info',
}

export const RULES = {
  capRatio: 1.2, capExtra: 2, capSkipGames: [252490], engineLimit: { 240: 65, 730: 65 } as Record<number, number>,
  capPoints: 4, flatRange: 1, flatShare: 0.95, botShare: 0.8, botMin: 1,
}

// Servers checked by hand: the rules fire on them, but the online is honest, so they never get a flag.
export const VERIFIED_SERVERS: readonly number[] = [
  12256, // Civil Networks, Garry's Mod: really goes over its limit of 128 at peak hours
]

export const SPIKE = {
  days: 7, madHours: 168, z: 6, minAbs: 10, minRel: 1, sigmaFloor: 1, gameZ: 3, gameEventHours: 24, highHours: 168, gameAnomalyZ: 4,
}

// ---------------------------------------------------------------------------------- rules a-c, one server, one UTC day

// `count` points of the day had these players and limit (both from the same Steam answer); bots = their sum
export interface PointGroup {
  players: number
  maxPlayers: number
  bots: number
  count: number
}

export interface DayCheck {
  points: number
  overPoints: number
  overPlayersMax: number // the most players in a point over the limit, and the limit of that point (for the reason)
  overLimit: number
  pMin: number
  pMax: number
  botShare: number // B / (P + B)
  botsMean: number // B / C_d
  cap: boolean
  flat: boolean
  bots: boolean
}

export function isOver(appid: number, players: number, maxPlayers: number): boolean {
  const capOk = !RULES.capSkipGames.includes(appid) && maxPlayers > 0
  return (capOk && players > RULES.capRatio * maxPlayers + RULES.capExtra) || players > (RULES.engineLimit[appid] ?? Infinity)
}

// groups: every point of the server in the day; collected: C_d, collections of its game that day (> 0)
export function dayRules(appid: number, groups: PointGroup[], collected: number): DayCheck {
  let points = 0, overPoints = 0, overPlayersMax = 0, overLimit = 0, P = 0, B = 0
  let pMin = Infinity, pMax = -Infinity, allFull = true
  for (const g of groups) {
    points += g.count
    P += g.players * g.count
    B += g.bots
    pMin = Math.min(pMin, g.players)
    pMax = Math.max(pMax, g.players)
    if (!(g.maxPlayers > 0 && g.players === g.maxPlayers)) allFull = false
    if (isOver(appid, g.players, g.maxPlayers)) {
      overPoints += g.count
      if (g.players > overPlayersMax) [overPlayersMax, overLimit] = [g.players, g.maxPlayers]
    }
  }
  const botShare = P + B > 0 ? B / (P + B) : 0
  const botsMean = B / collected
  return {
    points, overPoints, overPlayersMax, overLimit, pMin, pMax, botShare, botsMean,
    cap: overPoints >= RULES.capPoints,
    flat: points >= RULES.flatShare * collected && pMax - pMin <= RULES.flatRange && !allFull,
    bots: botShare >= RULES.botShare && botsMean >= RULES.botMin,
  }
}

// ------------------------------------------------------------------------------------------------------- rule d

// median of the values that are not NaN; NaN if there are none (numpy nanmedian)
function nanMedian(values: number[]): number {
  const v = values.filter((x) => !Number.isNaN(x)).sort((a, b) => a - b)
  if (v.length === 0) return NaN
  const mid = v.length >> 1
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

// y: hourly online from the first hour of the series, NaN = no collection that hour.
// E_h = median of the same hour on the 7 previous days; r = y − E; σ_h = max(1.4826·MAD of r over [h−168, h−1], 1);
// z_h = r_h / σ_h. E is NaN for the first 168 hours, σ and z for the first 336 (and wherever the inputs are NaN).
// from: compute only hours ≥ from (the earlier ones stay NaN), to skip work outside the checked day.
export function robustZ(y: number[], from = 0): { E: number[]; sigma: number[]; z: number[] } {
  const n = y.length
  const season = 24 * SPIKE.days
  const start = season + SPIKE.madHours
  const E = new Array<number>(n).fill(NaN)
  const sigma = new Array<number>(n).fill(NaN)
  const z = new Array<number>(n).fill(NaN)
  for (let h = Math.max(season, from - SPIKE.madHours); h < n; h++) {
    E[h] = nanMedian(Array.from({ length: SPIKE.days }, (_, j) => y[h - 24 * (j + 1)]))
  }
  const r = y.map((v, h) => v - E[h])
  for (let h = Math.max(start, from); h < n; h++) {
    const w = r.slice(h - SPIKE.madHours, h)
    const m = nanMedian(w)
    sigma[h] = Math.max(1.4826 * nanMedian(w.map((v) => Math.abs(v - m))), SPIKE.sigmaFloor) // NaN stays NaN
    z[h] = r[h] / sigma[h]
  }
  return { E, sigma, z }
}

// hours h where the game's own z was ≥ 3 at some hour of [h−23, h]: a game-wide event, not a server's spike
export function gameEvents(gameZ: number[]): boolean[] {
  let last = -Infinity
  return gameZ.map((z, h) => {
    if (z >= SPIKE.gameZ) last = h
    return h - last < SPIKE.gameEventHours
  })
}

export interface SpikeHour {
  hour: number // index in y
  kind: 'spike_up' | 'drop'
  y: number
  E: number
  sigma: number
  z: number
}

// y: server series, event: gameEvents of its game over the same hours. Checks hours ≥ from.
export function spikeFlags(y: number[], event: boolean[], from = 0): SpikeHour[] {
  const { E, sigma, z } = robustZ(y, from)
  const out: SpikeHour[] = []
  for (let h = from; h < y.length; h++) {
    if (Number.isNaN(z[h])) continue
    const r = y[h] - E[h]
    // a new high over the previous 168 hours; hours without collection do not count, at least 84 must have one
    const prev = y.slice(Math.max(0, h - SPIKE.highHours), h).filter((v) => !Number.isNaN(v))
    const newHigh = prev.length >= SPIKE.highHours / 2 && y[h] > Math.max(...prev)
    const at = { hour: h, y: y[h], E: E[h], sigma: sigma[h], z: z[h] }
    if (z[h] >= SPIKE.z && r >= SPIKE.minAbs && y[h] >= (1 + SPIKE.minRel) * E[h] && newHigh && !event[h]) {
      out.push({ ...at, kind: 'spike_up' })
    } else if (z[h] <= -SPIKE.z && r <= -SPIKE.minAbs && y[h] <= E[h] / (1 + SPIKE.minRel)) {
      out.push({ ...at, kind: 'drop' })
    }
  }
  return out
}

