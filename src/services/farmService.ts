import type { EntityManager } from 'typeorm'

import { AppDataSource } from '../config/database'
import type { FarmLimits } from '../config/games'
import { logger } from '../logger'
import { AddressCount, StoredMark, markDays, markSlot } from './farms'
import { DAY_MS, startOfDay } from './storagePartitions'
import { storageReady } from './storageService'

// Keeps the marks of farm addresses. Nothing here may break or hold up a collection: each step is one transaction with
// a limit on every statement, it logs its own failure and returns.
const STATEMENT_TIMEOUT_MS = 5_000

async function guarded(what: string, step: (db: EntityManager) => Promise<void>): Promise<boolean> {
  if (!storageReady()) return true // the migrations failed: there may be no tables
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
export async function closeFarmDays(slot: Date): Promise<void> {
  await guarded('closing the days', async (db) => {
    const [rows] = await db.query<[Array<{ appid: number; ip: string; day: number; slots: number; servers: number; players: number }>, number]>(
      `DELETE FROM farm_days WHERE day < $1::date
       RETURNING appid, ip, (extract(epoch FROM day) * 1000)::float8 AS day, slots, servers_sum AS servers, players_sum::float8 AS players`,
      [startOfDay(slot).toISOString().slice(0, 10)],
    )
    if (rows.length === 0) return
    const firstEnd = rows.reduce((min, r) => Math.min(min, r.day), Infinity) + DAY_MS
    for (const appid of new Set(rows.map((r) => r.appid))) {
      const days = rows.filter((r) => r.appid === appid)
      const changed = markDays(days, await readMarks(db, appid, firstEnd))
      await saveMarks(db, appid, changed)
      logger.info(`[appid:${appid}] Farms: closed ${days.length} address day(s), ${changed.length} mark(s) set or extended`)
    }
  })
}

// One collection: adds it to the day of each address, saves the marks that fired and the totals of the marked addresses.
// An empty answer is skipped like the collection itself. A slot is collected once (see runCollectJob), so it is added once
export async function recordFarms(appid: number, limits: FarmLimits, counts: Map<string, AddressCount>, slot: Date): Promise<void> {
  if (counts.size === 0) return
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
    const farms = markSlot(counts, limits, await readMarks(db, appid, slot.getTime()), slot.getTime())
    await saveMarks(db, appid, farms.changed)
    await db.query('UPDATE games SET farm_servers = $1, farm_players = $2 WHERE appid = $3', [farms.servers, farms.players, appid])
    logger.info(`[appid:${appid}] Farms: ${farms.addresses} of ${counts.size} address(es) marked, ${farms.servers} server(s), ${farms.players} player(s)`)
  })
  // the totals of an earlier collection must not pass for this one
  if (!ok) await guarded(`clearing appid ${appid}`, async (db) => {
    await db.query('UPDATE games SET farm_servers = NULL, farm_players = NULL WHERE appid = $1', [appid])
  })
}
