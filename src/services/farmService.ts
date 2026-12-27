import type { EntityManager } from 'typeorm'

import { AppDataSource } from '../config/database'
import type { FarmLimits } from '../config/games'
import { logger } from '../logger'
import { AddressCount, StoredMark, isMarked, markDays, markSlot } from './farms'
import { DAY_MS, HOUR_MS, startOfDay } from './storagePartitions'

// Keeps the marks of farm addresses. Nothing here may break or hold up a collection: each step is one transaction with
// a limit on every statement, it logs its own failure and returns.
const STATEMENT_TIMEOUT_MS = 5_000
const PENDING_MAX = 96 // collections of one game, a day

interface Collection { limits: FarmLimits; counts: Map<string, AddressCount>; slot: Date }

// What a collection needs to know: the addresses marked at its slot, also those missing from the answer.
// complete = false: only the farms seen in this answer are known, not the earlier marks, so no totals can be made
export interface SlotFarms { marked: Set<string>; complete: boolean }

// The state between two collections; a failure of the tables is bridged from here
const remembered = new Map<number, Map<string, StoredMark>>() // the marks of each game after the last success
const pending = new Map<number, Collection[]>() // collections not saved yet, oldest first
let closedDay = -1 // the last day at whose start the days before it were closed
let daysOpen = false // a finished day could not be checked: its marks are missing

// The retries of the rollup can meet the next collection: two steps at once would save one collection twice
let lastStep: Promise<unknown> = Promise.resolve()
function inTurn<T>(step: () => Promise<T>): Promise<T> {
  const run = lastStep.then(step)
  lastStep = run.catch(() => undefined)
  return run
}

// False while marks that belong to finished hours are not saved. The hourly rollup waits: it would count farms as players
export const farmsSaved = (): boolean => !daysOpen && [...pending.values()].every((queue) => queue.length === 0)

async function guarded(what: string, step: (db: EntityManager) => Promise<void>): Promise<boolean> {
  try {
    await AppDataSource.transaction(async (db) => {
      await db.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`)
      await step(db)
    })
    return true
  } catch (err: unknown) {
    logger.error(`Farms: ${what} failed: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

// The latest mark of every address of the game, without those that ran out before `from`: a trigger at `from` or later
// starts a new mark for them anyway
async function readMarks(db: EntityManager, appid: number, from: number): Promise<Map<string, StoredMark>> {
  const rows = await db.query<Array<Omit<StoredMark, 'start' | 'until'> & { started_at: Date; until: Date }>>(
    `SELECT ip, started_at, until, reason, slots, servers_sum AS servers, players_sum::float8 AS players, players_max AS "playersMax"
     FROM farm_marks WHERE appid = $1 AND until >= $2 ORDER BY started_at`,
    [appid, new Date(from)],
  )
  return new Map(rows.map(({ started_at, until, ...r }) => [r.ip, { ...r, start: started_at.getTime(), until: until.getTime() }]))
}

async function saveMarks(db: EntityManager, appid: number, marks: StoredMark[]): Promise<void> {
  if (marks.length === 0) return
  await db.query(
    `INSERT INTO farm_marks (appid, ip, started_at, until, reason, slots, servers_sum, players_sum, players_max)
     SELECT $1, ip, "startedAt", until, reason, slots, servers, players, "playersMax"
     FROM jsonb_to_recordset($2::jsonb) AS m (ip text, "startedAt" timestamptz, until timestamptz, reason text, slots int,
                                             servers int, players bigint, "playersMax" int)
     ON CONFLICT (appid, ip, started_at) DO UPDATE SET
       until       = EXCLUDED.until,
       reason      = EXCLUDED.reason,
       slots       = EXCLUDED.slots,
       servers_sum = EXCLUDED.servers_sum,
       players_sum = EXCLUDED.players_sum,
       players_max = EXCLUDED.players_max`,
    [appid, JSON.stringify(marks.map(({ start, until, ...m }) => ({ ...m, startedAt: new Date(start), until: new Date(until) })))],
  )
}

// Checks every day that ended before the slot, also the days left from before a stop of the Worker. The rows are
// deleted in the same transaction, so a day is checked once, or again as a whole after a failure
export const closeFarmDays = (slot: Date): Promise<void> => inTurn(() => closeDays(slot))

async function closeDays(slot: Date): Promise<void> {
  // a collection of yesterday that is still not saved belongs to the day that is closed now
  let saved = true
  for (const appid of pending.keys()) saved = saved && await savePending(appid)
  const closed = new Map<number, Map<string, StoredMark>>()
  const ok = saved && await guarded('closing the days', async (db) => {
    const [rows] = await db.query<[Array<{ appid: number; ip: string; day: number; slots: number; servers: number; players: number }>, number]>(
      `DELETE FROM farm_days WHERE day < $1::date
       RETURNING appid, ip, (extract(epoch FROM day) * 1000)::float8 AS day, slots, servers_sum AS servers, players_sum::float8 AS players`,
      [startOfDay(slot).toISOString().slice(0, 10)],
    )
    if (rows.length === 0) return
    const firstEnd = rows.reduce((min, r) => Math.min(min, r.day), Infinity) + DAY_MS
    for (const appid of new Set(rows.map((r) => r.appid))) {
      const days = rows.filter((r) => r.appid === appid)
      const marks = await readMarks(db, appid, firstEnd)
      const changed = markDays(days, marks)
      await saveMarks(db, appid, changed)
      closed.set(appid, marks)
      logger.info(`[appid:${appid}] Farms: closed ${days.length} address day(s), ${changed.length} mark(s) set or extended`)
    }
  })
  if (ok) {
    closedDay = startOfDay(slot).getTime()
    for (const [appid, marks] of closed) remembered.set(appid, marks)
  }
  daysOpen = closedDay !== startOfDay(slot).getTime() // a failure later in the day leaves nothing open
}

// One collection: adds it to the day of each address, saves the marks that fired and the totals of the marked addresses
async function saveCollection(appid: number, { limits, counts, slot }: Collection): Promise<boolean> {
  let marks = new Map<string, StoredMark>()
  const ok = await guarded(`recording appid ${appid}`, async (db) => {
    const addresses = [...counts.values()]
    await db.query(
      `INSERT INTO farm_days AS d (appid, ip, day, slots, servers_sum, players_sum)
       SELECT $1, ip, $2::date, 1, servers, players FROM unnest($3::text[], $4::int[], $5::int[]) AS a (ip, servers, players)
       ON CONFLICT (appid, ip, day) DO UPDATE SET
         slots       = d.slots + 1,
         servers_sum = d.servers_sum + EXCLUDED.servers_sum,
         players_sum = d.players_sum + EXCLUDED.players_sum`,
      [appid, startOfDay(slot).toISOString().slice(0, 10), [...counts.keys()], addresses.map((a) => a.servers), addresses.map((a) => a.players)],
    )
    marks = await readMarks(db, appid, slot.getTime())
    const farms = markSlot(counts, limits, marks, slot.getTime())
    await saveMarks(db, appid, farms.changed)
    await db.query('UPDATE games SET farm_servers = $1, farm_players = $2 WHERE appid = $3', [farms.servers, farms.players, appid])
    logger.info(`[appid:${appid}] Farms: ${farms.addresses} of ${counts.size} address(es) marked, ${farms.servers} server(s), ${farms.players} player(s)`)
  })
  if (ok) remembered.set(appid, marks)
  return ok
}

// In the order of the collections: marks cannot be set backwards
async function savePending(appid: number): Promise<boolean> {
  const queue = pending.get(appid) ?? []
  while (queue.length > 0) {
    if (!await saveCollection(appid, queue[0])) return false
    queue.shift()
  }
  return true
}

// Returns the farms of this collection. When the tables fail, the collection waits in memory for the next attempt, and
// its farms come from the last known marks and the triggers of this answer. A slot is collected once (see
// runCollectJob), so it is added once
export const recordFarms = (appid: number, limits: FarmLimits, counts: Map<string, AddressCount>, slot: Date): Promise<SlotFarms> =>
  inTurn(() => record(appid, limits, counts, slot))

async function record(appid: number, limits: FarmLimits, counts: Map<string, AddressCount>, slot: Date): Promise<SlotFarms> {
  const queue = pending.get(appid) ?? []
  pending.set(appid, queue)
  queue.push({ limits, counts, slot })
  if (queue.length > PENDING_MAX) queue.shift()

  const t = slot.getTime()
  const ok = await savePending(appid)
  const marks = remembered.get(appid) ?? new Map<string, StoredMark>()
  if (!ok) {
    markSlot(counts, limits, marks, t) // extends the known marks, so the next collections see it too
    // the totals of an earlier collection must not pass for this one
    await guarded(`clearing appid ${appid}`, async (db) => {
      await db.query('UPDATE games SET farm_servers = NULL, farm_players = NULL WHERE appid = $1', [appid])
    })
  }
  return {
    marked: new Set([...marks.values()].filter((m) => isMarked(m, t)).map((m) => m.ip)),
    complete: remembered.has(appid) && !daysOpen,
  }
}

// The first whole hour collected without farms: from here on the hours of maps are clean. Set once, a restart keeps it
let startSaved = false
export async function saveExclusionStart(slot: Date): Promise<void> {
  if (startSaved) return
  startSaved = await guarded('saving the start', async (db) => {
    await db.query(
      `INSERT INTO storage_state (name, done_until) VALUES ('farms_excluded', $1) ON CONFLICT (name) DO NOTHING`,
      [new Date(Math.ceil(slot.getTime() / HOUR_MS) * HOUR_MS)],
    )
  })
}
