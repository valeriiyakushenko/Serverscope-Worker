import { AppDataSource } from '../config/database'
import { logger } from '../logger'
import { markedSql } from './farms'
import { RANKING_TOP, STATUS_TOP, ServerEvent, TopServer, becameActive, topEnteredEvents } from './events'
import { storageReady } from './storageService'

// Writes the events the API sends to webhooks. Nothing here may break a collection or a ranking: every function logs
// its own failure and returns, and an event that was not written is lost.

async function guarded<T>(what: string, empty: T, step: () => Promise<T>): Promise<T> {
  if (!storageReady()) return empty // the migrations failed: there may be no table
  try {
    return await step()
  } catch (err: unknown) {
    logger.error(`Events: ${what} failed: ${err instanceof Error ? err.message : String(err)}`)
    return empty
  }
}

export async function saveEvents(events: ServerEvent[]): Promise<void> {
  if (events.length === 0) return
  await guarded('saving', undefined, async () => {
    // one statement outside any longer transaction: the API reads an event one minute after created_at
    await AppDataSource.query(
      `INSERT INTO events (type, server_id, appid, payload)
       SELECT type, "serverId", appid, payload
       FROM jsonb_to_recordset($1::jsonb) AS e (type text, "serverId" int, appid int, payload jsonb)`,
      [JSON.stringify(events)],
    )
    logger.info(`Events: saved ${events.length}`)
  })
}

// Read before a collection updates the servers: afterwards the previous is_online is gone
export async function readTopServers(appid: number): Promise<TopServer[]> {
  return guarded('reading the top servers', [], () => AppDataSource.query<TopServer[]>(
    `SELECT id, ip || ':' || query_port AS address, name, rank, is_online AS "isOnline", last_seen_at AS "lastSeenAt"
     FROM servers WHERE appid = $1 AND rank BETWEEN 1 AND $2`,
    [appid, STATUS_TOP],
  ))
}

// The new top against the last saved rating v2 of the game: call before the new one is saved, and save the result after.
// Not against servers.rank: on the first day it still holds the places of rating v1
export async function findTopEntered(appid: number, rankedIds: number[]): Promise<ServerEvent[]> {
  return guarded('comparing the top', [], async () => {
    const top = rankedIds.slice(0, RANKING_TOP)
    const before = await AppDataSource.query<Array<{ id: number; name: string; rank: number }>>(
      `WITH last AS (
         SELECT server_id, rank FROM server_rankings_v2
         WHERE appid = $1 AND (rank <= $2 OR server_id = ANY($3::int[]))
           AND calculated_at = (SELECT MAX(calculated_at) FROM server_rankings_v2 WHERE appid = $1)
       )
       SELECT s.id, s.name, COALESCE(last.rank, 0) AS rank
       FROM servers s LEFT JOIN last ON last.server_id = s.id
       WHERE s.id = ANY($3::int[] || ARRAY(SELECT server_id FROM last))`,
      [appid, RANKING_TOP, top],
    )
    return topEnteredEvents(appid, before, top)
  })
}

// day: a whole flagged UTC day, YYYY-MM-DD. A rule can become active only on a day it fired. Farms get flags, but no
// events: neither the addresses marked during the day nor those marked by its own sums at the midnight after it
export async function recordAnomalies(day: string): Promise<void> {
  await guarded('anomalies', undefined, async () => {
    const rows = await AppDataSource.query<Array<{
      id: number; appid: number; name: string; rule: string; cls: 'hard' | 'soft'; reason: string; daysAgo: number[]
    }>>(
      `SELECT s.id, s.appid, s.name, f.rule, f.cls, f.reason,
              ARRAY(SELECT f.day - p.day FROM anomaly_flags p
                    WHERE p.series_type = 'server' AND p.series_id = f.series_id AND p.rule = f.rule
                      AND p.day BETWEEN f.day - 7 AND f.day) AS "daysAgo"
       FROM anomaly_flags f JOIN servers s ON s.id = f.series_id
       WHERE f.series_type = 'server' AND f.day = $1 AND f.cls IN ('hard', 'soft')
         AND NOT ${markedSql('s', `(f.day + 1)::timestamp AT TIME ZONE 'UTC'`)}
       ORDER BY s.id, f.rule`,
      [day],
    )
    await saveEvents(rows.filter((r) => becameActive(r.cls, r.daysAgo)).map((r) => ({
      type: 'anomaly.detected', serverId: r.id, appid: r.appid,
      payload: { name: r.name, rule: r.rule, class: r.cls, day, reason: r.reason },
    })))
  })
}

export async function deleteOldEvents(): Promise<void> {
  await guarded('deleting old rows', undefined, async () => {
    await AppDataSource.query(`DELETE FROM events WHERE created_at < now() - INTERVAL '7 days'`)
  })
}
