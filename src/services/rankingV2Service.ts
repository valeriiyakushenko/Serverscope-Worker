import { EntityManager } from 'typeorm'

import { AppDataSource } from '../config/database'
import { TRACKED_GAMES } from '../config/games'
import { logger } from '../logger'
import { COPY_NETWORKS } from '../config/copyNetworks'
import { rankedOnce } from './copies'
import { findTopEntered, saveEvents } from './eventService'
import { markedSql } from './farms'
import { DayRow, Flag, HardFlag, penalizedServers, RankedV2, rankV2 } from './rankingV2'
import { DAY_MS } from './storagePartitions'

const CHUNK_SIZE = 500
const WINDOW_DAYS = 7
const SAVE_ATTEMPTS = 60
const RETRY_MS = 5_000
const LOCK_NOT_AVAILABLE = '55P03'
// Soft flags (bots, spikes) cost nothing: none of the 50 checked by hand was a fake. So they are not read either
const FLAG_PENALTY: Record<Flag, number> = { hard: 1, soft: 0 }

// same rule as v1: only servers seen within 48 hours are ranked, without farms: addresses marked at the start of the day.
// $1 = appid, $2 = time of the run, $3 = start of the calculation day. Exported so it can be tried on a real database
export const RANKED_SERVERS_SQL = `
  SELECT s.id AS "serverId", s.name FROM servers s
  WHERE s.appid = $1 AND s.last_seen_at >= $2::timestamptz - INTERVAL '48 hours' AND NOT ${markedSql('s', '$3::timestamptz')}`

// $1 = appid, $2 = window start, $3 = window end (start of the calculation day), $4 = time of the run
const DAILY_SQL = `
  SELECT h.server_id AS "serverId", to_char(h.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
         SUM(h.players_sum)::int AS "playersSum", SUM(h.samples)::int AS samples
  FROM online_hourly h
  WHERE h.server_id IN (SELECT id FROM servers WHERE appid = $1 AND last_seen_at >= $4::timestamptz - INTERVAL '48 hours')
    AND h.hour >= $2 AND h.hour < $3
  GROUP BY 1, 2`

// $1 = appid, $2 = window start, $3 = window end.
// Collections that happened in each hour of the game: the most points any server of the game has in that hour.
// A missed collection leaves every server at most 3. Rows above 4 come from a server listed by two games.
// shortcut: a collection cut short after a few points still counts (one such hour so far, 01.12.2026 23:00, CS2);
// switch to counting slots in game_hourly once its samples are grouped by slot
const COLLECTED_SQL = `
  SELECT to_char(hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, SUM(slots)::int AS collected
  FROM (
    SELECT h.hour, MAX(h.samples) FILTER (WHERE h.samples <= 4) AS slots
    FROM online_hourly h
    WHERE h.server_id IN (SELECT id FROM servers WHERE appid = $1)
      AND h.hour >= $2 AND h.hour < $3
    GROUP BY h.hour
  ) hours
  GROUP BY 1`

// $1 = appid, $2 = days of the window as YYYY-MM-DD: a Date would be cast to date in the local time zone of Node
const HARD_FLAGS_SQL = `
  SELECT f.series_id AS "serverId", f.rule, (f.value->>'p_max')::int AS "pMax"
  FROM anomaly_flags f JOIN servers s ON s.id = f.series_id
  WHERE f.series_type = 'server' AND f.cls = 'hard' AND f.day = ANY($2::date[]) AND s.appid = $1`

// $1 = appid, $2 = day of the calculation. The places the site shows are copied from the rows just saved; a server
// without a row gets 0. The 00:15 collection writes the same servers rows, so this one must not wait for a row while
// holding others: NOWAIT fails instead. A deadlock could cancel the collection, and its points are lost for good
const SAVE_PLACES_SQL = `
  WITH changed AS (
    SELECT s.id, COALESCE(r.rank, 0) AS rank
    FROM servers s
    LEFT JOIN server_rankings_v2 r ON r.server_id = s.id AND r.appid = s.appid AND r.calculated_at = $2
    WHERE s.appid = $1 AND s.rank <> COALESCE(r.rank, 0)
    FOR NO KEY UPDATE OF s NOWAIT
  )
  UPDATE servers SET rank = changed.rank FROM changed WHERE servers.id = changed.id`

// Repeats the transaction while the collection holds the rows of the game: it holds them for seconds, chunk by chunk
async function saveWhenFree(save: (db: EntityManager) => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await AppDataSource.transaction(save)
    } catch (err: unknown) {
      if ((err as { code?: string }).code !== LOCK_NOT_AVAILABLE || attempt === SAVE_ATTEMPTS) throw err
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
    }
  }
}

export function windowStartOf(dayStart: Date): Date {
  return new Date(dayStart.getTime() - WINDOW_DAYS * DAY_MS)
}

export async function loadCollected(appid: number, dayStart: Date): Promise<Map<string, number>> {
  const windowStart = windowStartOf(dayStart)
  // every day of the window, so a day without any collection counts as 0 instead of being left out
  const collected = new Map<string, number>()
  for (let t = windowStart.getTime(); t < dayStart.getTime(); t += DAY_MS) collected.set(new Date(t).toISOString().slice(0, 10), 0)
  const counts = await AppDataSource.query<Array<{ day: string; collected: number }>>(COLLECTED_SQL, [appid, windowStart, dayStart])
  for (const r of counts) collected.set(r.day, r.collected)
  return collected
}

// Replaces the rows of one game and day; call it inside a transaction
export async function replaceRows(db: EntityManager, appid: number, dayStart: Date, ranked: RankedV2[]): Promise<void> {
  await db.query('DELETE FROM server_rankings_v2 WHERE appid = $1 AND calculated_at = $2', [appid, dayStart])
  for (let i = 0; i < ranked.length; i += CHUNK_SIZE) {
    const chunk = ranked.slice(i, i + CHUNK_SIZE)
    const values = chunk.map((_, j) => `(${Array.from({ length: 9 }, (_, k) => `$${j * 9 + k + 1}`).join(', ')})`).join(', ')
    const flat = chunk.flatMap((r, j) => [
      r.serverId, dayStart, appid, r.level, r.uptime, r.levelNorm, r.penalty, r.score, i + j + 1,
    ])
    // a server listed by two games may already be in the table under the other game: the last one wins
    await db.query(
      `INSERT INTO server_rankings_v2 (server_id, calculated_at, appid, level, uptime, level_norm, penalty, score, rank)
       VALUES ${values}
       ON CONFLICT (server_id, calculated_at) DO UPDATE SET
         appid = EXCLUDED.appid, level = EXCLUDED.level, uptime = EXCLUDED.uptime, level_norm = EXCLUDED.level_norm,
         penalty = EXCLUDED.penalty, score = EXCLUDED.score, rank = EXCLUDED.rank`,
      flat,
    )
  }
}

async function rankGame(appid: number, now: Date, dayStart: Date): Promise<void> {
  const collected = await loadCollected(appid, dayStart)
  const penalized = penalizedServers(await AppDataSource.query<HardFlag[]>(HARD_FLAGS_SQL, [appid, [...collected.keys()]]))
  const seen = await AppDataSource.query<Array<{ serverId: number; name: string }>>(RANKED_SERVERS_SQL, [appid, now, dayStart])
  const copiesOnce = TRACKED_GAMES.some((g) => g.appid === appid && g.copiesOnce)
  const servers = (copiesOnce ? rankedOnce(seen, COPY_NETWORKS) : seen)
    .map(({ serverId }) => ({ serverId, flag: penalized.has(serverId) ? 'hard' as const : undefined }))
  const rows = await AppDataSource.query<DayRow[]>(DAILY_SQL, [appid, windowStartOf(dayStart), dayStart, now])
  const ranked = rankV2(collected, servers, rows, FLAG_PENALTY)
  const days = [...collected.values()].join('/')
  if (!ranked) {
    logger.warn(`[appid:${appid}] Rating v2 skipped: fewer than 5 days of the window have 88+ collections (${days})`)
    return
  }

  const entered = await findTopEntered(appid, ranked.map((r) => r.serverId))

  // one transaction per game, so the site never shows a mix of two ratings; a second run the same day replaces the rows
  await saveWhenFree(async (db) => {
    await replaceRows(db, appid, dayStart, ranked)
    await db.query(SAVE_PLACES_SQL, [appid, dayStart]) // last: the collection waits for these rows until the commit
  })
  logger.info(`[appid:${appid}] Rating v2 saved for ${ranked.length} server(s), ${ranked.filter((r) => r.penalty > 0).length} penalised, collections per day ${days}`)
  await saveEvents(entered)
}

export async function calculateRankingsV2(): Promise<void> {
  const now = new Date()
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))

  // the last hour of the window is rolled up after the 00:00 collection; without it the last day looks short
  const [state] = await AppDataSource.query<Array<{ done_until: Date }>>(
    `SELECT done_until FROM storage_state WHERE name = 'hourly'`,
  )
  if (!state || state.done_until.getTime() < dayStart.getTime()) {
    logger.warn(`Rating v2 skipped: hours are rolled up only to ${state?.done_until.toISOString() ?? 'nothing'}`)
    return
  }

  logger.info(`Calculating rating v2 for ${TRACKED_GAMES.length} game(s)...`)
  for (const { appid } of TRACKED_GAMES) {
    try {
      await rankGame(appid, now, dayStart)
    } catch (err) {
      logger.error(`[appid:${appid}] Rating v2 failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  logger.info('Rating v2 calculation complete')
}
