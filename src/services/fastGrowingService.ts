import { AppDataSource } from '../config/database'
import { TRACKED_GAMES } from '../config/games'
import { logger } from '../logger'
import { DailyServer, fastGrowing, GROWTH, GrowingServer } from './fastGrowing'
import { markedSql } from './farms'
import { DAY_MS, startOfDay } from './storagePartitions'

// Servers that never had a day with 3 players on average are not read: they cannot be listed, and as the former address
// of a moved server they would not change its base noticeably
const MIN_DAY_PLAYERS_SUM = 3 * 96

// $1 = first day, $2 = end (exclusive), both YYYY-MM-DD, $3 = players_sum of the best day,
// $4 = the calculation day: addresses marked at its start are farms. One row per server
const SERIES_SQL = `
  SELECT s.id AS "serverId", s.appid, s.ip, s.name,
         array_agg(d.day - $1::date) AS days, array_agg(d.players_sum) AS sums
  FROM online_daily d JOIN servers s ON s.id = d.server_id
  WHERE d.day >= $1::date AND d.day < $2::date AND NOT ${markedSql('s', '$4::timestamptz')}
  GROUP BY s.id
  HAVING MAX(d.players_sum) >= $3`

// $1 = first day, $2 = end
const COLLECTED_SQL = `
  SELECT appid, (hour AT TIME ZONE 'UTC')::date - ($1::timestamptz AT TIME ZONE 'UTC')::date AS day, SUM(samples)::int AS collected
  FROM game_hourly
  WHERE hour >= $1 AND hour < $2
  GROUP BY 1, 2`

// $1 = first day, $2 = end. Active = one hard rule on 2 or more of the last 7 days, the same as the mark on the site
const HARD_SQL = `
  SELECT DISTINCT series_id AS "serverId"
  FROM anomaly_flags
  WHERE series_type = 'server' AND cls = 'hard' AND day >= $1::date AND day < $2::date
  GROUP BY series_id, rule
  HAVING COUNT(*) >= 2`

const isoDay = (t: number): string => new Date(t).toISOString().slice(0, 10) // a Date would be cast to date in the local time zone

// The lists of all games for the day that starts at dayStart. Reads only
export async function findFastGrowing(dayStart: Date): Promise<Map<number, GrowingServer[]>> {
  const end = dayStart.getTime()
  const from = end - GROWTH.windowDays * DAY_MS

  const collected = new Map<number, number[]>()
  for (const r of await AppDataSource.query<Array<{ appid: number; day: number; collected: number }>>(COLLECTED_SQL, [new Date(from), dayStart])) {
    if (!collected.has(r.appid)) collected.set(r.appid, new Array<number>(GROWTH.windowDays).fill(0))
    collected.get(r.appid)![r.day] = r.collected
  }
  const hard = new Set((await AppDataSource.query<Array<{ serverId: number }>>(HARD_SQL, [isoDay(end - 7 * DAY_MS), isoDay(end)])).map((r) => r.serverId))

  const servers = new Map<number, DailyServer[]>()
  for (const r of await AppDataSource.query<Array<{ serverId: number; appid: number; ip: string; name: string; days: number[]; sums: number[] }>>(
    SERIES_SQL, [isoDay(from), isoDay(end), MIN_DAY_PLAYERS_SUM, dayStart],
  )) {
    const sums = new Array<number>(GROWTH.windowDays).fill(0)
    r.days.forEach((d, i) => { sums[d] = r.sums[i] })
    if (!servers.has(r.appid)) servers.set(r.appid, [])
    servers.get(r.appid)!.push({ serverId: r.serverId, ip: r.ip, name: r.name, sums })
  }

  const lists = new Map<number, GrowingServer[]>()
  for (const { appid, fastGrowing: enabled = true } of TRACKED_GAMES) {
    if (enabled) lists.set(appid, fastGrowing(appid, collected.get(appid) ?? [], servers.get(appid) ?? [], hard))
  }
  return lists
}

// One transaction for all games: a failed run leaves the lists of the day before. A second run replaces the rows of the day
export async function saveFastGrowing(dayStart: Date, lists: Map<number, GrowingServer[]>): Promise<void> {
  const rows = [...lists].flatMap(([appid, list]) => list.map((s, i) => ({ appid, rank: i + 1, ...s })))
  await AppDataSource.transaction(async (db) => {
    await db.query('DELETE FROM fast_growing_servers WHERE calculated_at = $1', [dayStart])
    await db.query(
      `INSERT INTO fast_growing_servers (calculated_at, appid, rank, server_id, level, base, growth)
       SELECT $1, * FROM unnest($2::int[], $3::int[], $4::int[], $5::numeric[], $6::numeric[], $7::numeric[])`,
      [dayStart, rows.map((r) => r.appid), rows.map((r) => r.rank), rows.map((r) => r.serverId),
        rows.map((r) => r.level), rows.map((r) => r.base), rows.map((r) => r.growth)],
    )
  })
}

export async function runFastGrowingJob(): Promise<void> {
  const startTime = Date.now()
  const today = startOfDay(new Date())
  const [state] = await AppDataSource.query<Array<{ done_until: Date }>>(`SELECT done_until FROM storage_state WHERE name = 'daily'`)
  if (!state || state.done_until.getTime() < today.getTime()) {
    logger.warn(`Fast growing servers skipped: days are rolled up only to ${state?.done_until.toISOString() ?? 'nothing'}`)
    return
  }

  const lists = await findFastGrowing(today)
  await saveFastGrowing(today, lists)
  const counts = [...lists].map(([appid, list]) => `${appid}: ${list.length}`).join(', ')
  logger.info(`Fast growing servers saved in ${((Date.now() - startTime) / 1000).toFixed(2)}s (${counts})`)
}
