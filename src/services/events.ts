// Which events a collection, a ranking or a day of flags gives, kept free of DB imports so it can be tested.
import { FlagClass } from './anomaly'

export const STATUS_TOP = 100 // server.offline and server.online: only the best servers of each game
export const RANKING_TOP = 10
const CUT_SHARE = 0.75
const ACTIVE_WINDOW = 7
const ACTIVE_DAYS = { hard: 2, soft: 3 } // days of the last 7 a rule must fire on to be active

export interface ServerEvent {
  type: 'server.offline' | 'server.online' | 'ranking.top_entered' | 'anomaly.detected'
  serverId: number
  appid: number
  payload: Record<string, unknown>
}

// Steam sometimes returns a part of the list far below the limit (CS2: 2 138 servers after 9 241). recent = sizes of
// the answers of the last hour; by itself the number of servers falls by less than a quarter an hour.
// shortcut: a cut that lasts over an hour passes as real, so that a real fall cannot keep servers online for good
export function isCutShort(size: number, recent: number[]): boolean {
  return size < CUT_SHARE * Math.max(0, ...recent)
}

export interface TopServer {
  id: number
  address: string // ip:query_port
  name: string
  rank: number
  isOnline: boolean
  lastSeenAt: Date
}

// before: the top servers as stored before this collection; players: the answer, by address.
// complete = a server missing from the answer has no players; otherwise nothing is known about it
export function statusEvents(appid: number, before: TopServer[], players: Map<string, number>, complete: boolean): ServerEvent[] {
  return before.flatMap((s): ServerEvent[] => {
    const now = players.get(s.address)
    if (now !== undefined && !s.isOnline) {
      return [{ type: 'server.online', serverId: s.id, appid, payload: { name: s.name, rank: s.rank, players: now } }]
    }
    if (now === undefined && s.isOnline && complete) {
      return [{ type: 'server.offline', serverId: s.id, appid, payload: { name: s.name, rank: s.rank, lastSeenAt: s.lastSeenAt } }]
    }
    return []
  })
}

const inTop = (rank: number): boolean => rank >= 1 && rank <= RANKING_TOP // 0 = not ranked

// before: the previous top and every server of the new one, with their previous ranks; top: ids of the new top, best first.
// The first ranking of a game gives nothing: there was no top to enter
export function topEnteredEvents(appid: number, before: Array<{ id: number; name: string; rank: number }>, top: number[]): ServerEvent[] {
  if (!before.some((s) => inTop(s.rank))) return []
  return top.flatMap((id, i): ServerEvent[] => {
    const s = before.find((b) => b.id === id)
    if (!s || inTop(s.rank)) return []
    return [{ type: 'ranking.top_entered', serverId: id, appid, payload: { name: s.name, rank: i + 1, previousRank: s.rank || null } }]
  })
}

// daysAgo: the days a rule fired for a server, 0 = the day just flagged. True when the rule is active in the 7 days
// that end with this day and was not in the 7 days that ended the day before
export function becameActive(cls: Exclude<FlagClass, 'info'>, daysAgo: number[]): boolean {
  const active = (end: number): boolean => daysAgo.filter((d) => d >= end && d < end + ACTIVE_WINDOW).length >= ACTIVE_DAYS[cls]
  return active(0) && !active(1)
}
