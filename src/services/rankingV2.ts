// Pure scoring step of rating v2, kept free of DB imports so it can be tested against the reference numbers.
//   a(s,d) = players_sum(s,d) / C(d)               C(d) = collections that happened that day
//   L(s)   = median of a(s,d) over usable days     U(s) = Σ samples / Σ C over usable days
//   z(s)   = ln(1 + L) / ln(1 + L_ref)             L_ref = 99th percentile of L over servers without a hard flag
//   score  = (0.75·z + 0.25·U) · (1 − penalty)

export type Flag = 'hard' | 'soft'

export interface DayRow {
  serverId: number
  day: string // YYYY-MM-DD, UTC
  playersSum: number
  samples: number
}

export interface RankedV2 {
  serverId: number
  level: number
  uptime: number
  levelNorm: number
  penalty: number
  score: number
}

export const V2 = { minDaySlots: 88, minUsableDays: 5, refQuantile: 0.99, wLevel: 0.75, wUptime: 0.25 }

// One hard flag of a server on one day; pMax = the most players in a point of that day, only `flat` has it
export interface HardFlag {
  serverId: number
  rule: 'cap' | 'flat'
  pMax: number | null
}

const PENALTY_DAYS = 2
const FLAT_MIN_PLAYERS = 4

// Servers whose hard flag counts for the rating: one rule on ≥ 2 days of the window.
// A `flat` day with 1-3 players does not count: a small server can honestly stand still. The flag itself stays.
export function penalizedServers(flags: HardFlag[]): Set<number> {
  const days = new Map<string, number>() // `${serverId} ${rule}` → days; the table has one row per server, day and rule
  for (const f of flags) {
    if (f.rule === 'flat' && (f.pMax ?? 0) < FLAT_MIN_PLAYERS) continue
    const key = `${f.serverId} ${f.rule}`
    days.set(key, (days.get(key) ?? 0) + 1)
  }
  return new Set([...days].filter(([, n]) => n >= PENALTY_DAYS).map(([key]) => parseInt(key, 10)))
}

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b)
  const mid = v.length >> 1
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

// linear interpolation between order statistics, like PERCENTILE_CONT
function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0
  const v = [...values].sort((a, b) => a - b)
  const pos = (v.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return v[lo] + (v[hi] - v[lo]) * (pos - lo)
}

// collected: C(d) for every day of the window. servers: the servers to rank (seen within 48 h) with their flag.
// rows: daily sums of those servers; a missing row is 0 players and 0 samples.
// Returns servers best first (rank = index + 1), or null when fewer than 5 days of the window are usable.
export function rankV2(
  collected: Map<string, number>,
  servers: Array<{ serverId: number; flag?: Flag }>,
  rows: DayRow[],
  penalty: Record<Flag, number>,
): RankedV2[] | null {
  const usable = [...collected].filter(([, c]) => c >= V2.minDaySlots)
  if (usable.length < V2.minUsableDays) return null
  const totalSlots = usable.reduce((sum, [, c]) => sum + c, 0)

  const players = new Map<string, number>() // `${serverId} ${day}` → players_sum
  const samples = new Map<number, number>()
  for (const r of rows) {
    if ((collected.get(r.day) ?? 0) < V2.minDaySlots) continue
    const key = `${r.serverId} ${r.day}`
    players.set(key, (players.get(key) ?? 0) + r.playersSum)
    samples.set(r.serverId, (samples.get(r.serverId) ?? 0) + r.samples)
  }

  const measured = servers.map((s) => ({
    ...s,
    level: median(usable.map(([day, c]) => (players.get(`${s.serverId} ${day}`) ?? 0) / c)),
    uptime: (samples.get(s.serverId) ?? 0) / totalSlots,
  }))
  const ref = quantile(measured.filter((s) => s.flag !== 'hard').map((s) => s.level), V2.refQuantile)

  const ranked = measured.map(({ serverId, flag, level, uptime }) => {
    const levelNorm = ref > 0 ? Math.log1p(level) / Math.log1p(ref) : 0
    const p = flag ? penalty[flag] : 0
    return { serverId, level, uptime, levelNorm, penalty: p, score: (V2.wLevel * levelNorm + V2.wUptime * uptime) * (1 - p) }
  })
  ranked.sort((a, b) => b.score - a.score || b.level - a.level || a.serverId - b.serverId)
  return ranked
}
