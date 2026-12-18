// Pure step of the list of fast growing servers, kept free of DB imports so it can be tested.
//   a(s,d) = players_sum(s,d) / C(d)        C(d) = collections of the game that day; under 88 the day is "no data"
//   R(s)   = median of a over the last 3 days
//   B(s)   = the best 3-day median among the 35 days that ended a week ago; 0 for a new server
//   G(s)   = (R + 10) / (B + 10)
// Listed: R ≥ 10, G ≥ 1.5, the growth still holds, not a farm, no active hard flag.

export interface DailyServer {
  serverId: number
  ip: string
  name: string
  sums: number[] // players_sum per day of the window, oldest first; no row = 0
}

export interface GrowingServer {
  serverId: number
  level: number
  base: number
  growth: number
}

export const GROWTH = {
  windowDays: 42, // 35 days of the base and the last 7
  recentDays: 7,
  levelDays: 3,
  minLevelDays: 2,
  minDaySlots: 88,
  minLevel: 10,
  smoothing: 10,
  minGrowth: 1.5,
  holdShare: 0.5,
  maxGroup: 5, // growing servers of a game on one address or under one name; honest networks have up to 5, farms more
}

// Days in a row a server must hold half of its level. A Rust wipe gives a peak that falls apart in 2-4 days
const HOLD_DAYS: Record<number, number> = { 252490: 5 }

// Letters only: servers put the date of the wipe and their number into the name
export function nameKey(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}]/gu, '')
}

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b)
  const mid = v.length >> 1
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

// median of the 3 days that end with `end`, or null when fewer than 2 of them have data
function levelAt(online: Array<number | null>, end: number): number | null {
  const days = online.slice(Math.max(0, end - GROWTH.levelDays + 1), end + 1).filter((a): a is number => a !== null)
  return days.length >= GROWTH.minLevelDays ? median(days) : null
}

function countBy(keys: string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  return counts
}

// One game. collected: C(d) for every day of the window, oldest first, the last one is yesterday.
// hard: servers with an active hard flag. Returns the list, the fastest growing server first.
export function fastGrowing(appid: number, collected: number[], servers: DailyServer[], hard: Set<number>): GrowingServer[] {
  const n = collected.length
  const usable = collected.map((c) => c >= GROWTH.minDaySlots)
  const lastDay = usable.lastIndexOf(true)
  if (lastDay < 0) return []

  // a name too short to tell servers apart gets a key of its own
  const keyOf = (s: DailyServer): string => {
    const key = nameKey(s.name)
    return key.length >= 3 ? key : `#${s.serverId}`
  }
  const measured = servers.map((s) => {
    const online = s.sums.map((sum, d) => (usable[d] ? sum / collected[d] : null))
    let base = 0
    for (let end = 0; end < n - GROWTH.recentDays; end++) base = Math.max(base, levelAt(online, end) ?? 0)
    return { ...s, key: keyOf(s), online, base, level: levelAt(online, n - 1) ?? 0 }
  })

  // a server that moved to another address is a new row under the same name; the old one is silent and hands over its base
  const moved = new Map<string, number>()
  for (const s of measured) {
    if (s.sums[lastDay] === 0) moved.set(s.key, Math.max(moved.get(s.key) ?? 0, s.base))
  }

  const grown = measured
    .map((s) => {
      const base = Math.max(s.base, moved.get(s.key) ?? 0)
      return { ...s, base, growth: (s.level + GROWTH.smoothing) / (base + GROWTH.smoothing) }
    })
    .filter((s) => s.level >= GROWTH.minLevel && s.growth >= GROWTH.minGrowth)
  const onIp = countBy(grown.map((s) => s.ip))
  const withName = countBy(grown.map((s) => s.key))

  const holdFrom = Math.min(lastDay, n - (HOLD_DAYS[appid] ?? 1))
  return grown
    .filter((s) => onIp.get(s.ip)! <= GROWTH.maxGroup && withName.get(s.key)! <= GROWTH.maxGroup && !hard.has(s.serverId))
    .filter((s) => s.online.slice(holdFrom).every((a) => a === null || a >= GROWTH.holdShare * s.level))
    .sort((a, b) => b.growth - a.growth || b.level - a.level || a.serverId - b.serverId)
    .map(({ serverId, level, base, growth }) => ({ serverId, level, base, growth }))
}
