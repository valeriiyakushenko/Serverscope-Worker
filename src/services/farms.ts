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

// SQL for "the address of `server` is marked at `at`". Marks of one address may touch or overlap: never join them
export const markedSql = (server: string, at: string): string =>
  `EXISTS (SELECT 1 FROM farm_marks m WHERE m.appid = ${server}.appid AND m.ip = ${server}.ip AND m.started_at <= ${at} AND ${at} < m.until)`

export const isMarked = (mark: FarmMark | undefined, t: number): boolean => mark !== undefined && mark.start <= t && t < mark.until

// The latest mark of an address after a trigger at `start`: the same mark with a later end, or a new one when the last has
// run out by then (the old one stays as history). Finished days are checked before newer collections; if one is checked
// late, a mark that is already there keeps its start and never gets a nearer end
export function extendMark(last: FarmMark | undefined, start: number, reason: SlotReason | DayReason): FarmMark {
  const until = start + FARM.keepMs
  if (last === undefined || start > last.until) return { start, until, reason }
  return until >= last.until ? { start: last.start, until, reason } : last
}

// What fired: the sums of one collection (slots = 1) or of a whole day, where the most players on one server is unknown
export interface StoredMark extends FarmMark, AddressDay {
  ip: string
  playersMax: number | null
}

// `marks` holds the latest mark of every address and is kept up to date; `changed` collects what has to be saved
export function fire(marks: Map<string, StoredMark>, changed: Map<string, StoredMark>, start: number, fired: Omit<StoredMark, 'start' | 'until'>): void {
  const last = marks.get(fired.ip)
  const next = extendMark(last, start, fired.reason)
  if (next === last) return
  const mark = { ...fired, start: next.start, until: next.until }
  marks.set(mark.ip, mark)
  changed.set(`${mark.ip} ${mark.start}`, mark) // days far apart can leave two marks of one address
}

// Finished days of one game, in any order. Returns the marks to save
export function markDays(days: Array<AddressDay & { ip: string; day: number }>, marks: Map<string, StoredMark>): StoredMark[] {
  const changed = new Map<string, StoredMark>()
  for (const { day, ip, slots, servers, players } of [...days].sort((a, b) => a.day - b.day)) {
    const reason = dayReason({ slots, servers, players })
    if (reason) fire(marks, changed, day + DAY_MS, { ip, reason, slots, servers, players, playersMax: null })
  }
  return [...changed.values()]
}

// One collection of one game at slot t. Returns the marks to save, and what the marked addresses hold in this answer,
// those marked just now included
export function markSlot(
  counts: Map<string, AddressCount>, limits: FarmLimits, marks: Map<string, StoredMark>, t: number,
): { changed: StoredMark[]; addresses: number; servers: number; players: number } {
  const changed = new Map<string, StoredMark>()
  const farms = { addresses: 0, servers: 0, players: 0 }
  for (const [ip, a] of counts) {
    const reason = slotReason(a, limits)
    if (reason) fire(marks, changed, t, { ip, reason, slots: 1, ...a })
    if (!isMarked(marks.get(ip), t)) continue
    farms.addresses++
    farms.servers += a.servers
    farms.players += a.players
  }
  return { changed: [...changed.values()], ...farms }
}
