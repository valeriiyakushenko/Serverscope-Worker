// Pure rules for farm addresses, kept free of DB imports so they can be tested against the reference numbers.
// A farm is an IP whose servers report invented players. The mark belongs to the address in one game and is a span of
// time, not a state "farm now": hours are rolled up after the collection and must see the mark as it was then.
// All times are epoch milliseconds, UTC.
import type { FarmLimits } from '../config/games'
import { DAY_MS } from './storagePartitions'

export const FARM = {
  fullServers: 20, fullPlayers: 20, // servers of an address, players per server
  smallServers: 5, smallPlayers: 30,
  daySlots: 48, dayServers: 20, dayPlayers: 12, // over a whole UTC day
  keepMs: 7 * DAY_MS,
}

export type SlotReason = 'max' | 'many' | 'full' | 'small_full'
export type DayReason = 'day_full' | 'day_one'

// One address in one collection
export interface AddressCount {
  servers: number
  players: number // without bots
  playersMax: number // the most players on one server
}

// The same address over a UTC day: sums over the collections that listed it
export interface AddressDay {
  slots: number
  servers: number
  players: number
}

// In force for start <= t < until
export interface FarmMark {
  start: number
  until: number
  reason: SlotReason | DayReason // of the latest trigger
}

// By IP. Takes the whole Steam answer, before anything is dropped from it; an address:port listed twice counts once
export function countAddresses(servers: Array<{ addr: string; players: number }>): Map<string, AddressCount> {
  const seen = new Set<string>()
  const counts = new Map<string, AddressCount>()
  for (const { addr, players } of servers) {
    const colon = addr.lastIndexOf(':')
    if (colon <= 0 || seen.has(addr)) continue
    seen.add(addr)
    const ip = addr.slice(0, colon)
    const c = counts.get(ip) ?? { servers: 0, players: 0, playersMax: 0 }
    c.servers++
    c.players += players
    c.playersMax = Math.max(c.playersMax, players)
    counts.set(ip, c)
  }
  return counts
}

// The first condition that holds in one collection. Averages are compared without division, so the limits are exact
export function slotReason(a: AddressCount, limits: FarmLimits): SlotReason | null {
  if (a.playersMax > limits.maxPlayers) return 'max'
  if (a.servers >= limits.manyServers) return 'many'
  if (a.servers >= FARM.fullServers && a.players >= FARM.fullPlayers * a.servers) return 'full'
  if (a.servers >= FARM.smallServers && a.players >= FARM.smallPlayers * a.servers) return 'small_full'
  return null
}

// A finished day; its mark starts at the midnight that ends the day
export function dayReason(d: AddressDay): DayReason | null {
  if (d.slots < FARM.daySlots || d.servers < FARM.dayServers * d.slots) return null
  if (d.players >= FARM.dayPlayers * d.servers) return 'day_full'
  if (10 * d.players <= 12 * d.servers) return 'day_one' // at most 1.2 players on each server
  return null
}

export const isMarked = (mark: FarmMark | undefined, t: number): boolean => mark !== undefined && mark.start <= t && t < mark.until

// The latest mark of an address after a trigger at `start`: the same mark with a later end, or a new one when the last has
// run out by then (the old one stays as history). Finished days are checked before newer collections; if one is checked
// late, a mark that is already there keeps its start and never gets a nearer end
export function extendMark(last: FarmMark | undefined, start: number, reason: SlotReason | DayReason): FarmMark {
  const until = start + FARM.keepMs
  if (last === undefined || start > last.until) return { start, until, reason }
  return until >= last.until ? { start: last.start, until, reason } : last
}
