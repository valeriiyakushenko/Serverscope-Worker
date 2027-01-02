import { AppDataSource } from '../config/database'
import { COPY_NETWORKS } from '../config/copyNetworks'
import { TRACKED_GAMES } from '../config/games'
import { logger } from '../logger'
import { closeFarmDays, farmsSaved } from './farmService'
import { PlacePoint, PlaceTotal, placeTotals } from './placeTotals'
import {
  DAY_MS,
  HOUR_MS,
  Partition,
  dayPartitions,
  expiredPartitions,
  monthPartitions,
  startOfDay,
  startOfHour,
} from './storagePartitions'

// Tiered storage: 15-minute points for 48 hours, hourly rows for 90 days, daily rows and
// the hourly history of each game forever, plus hourly online by map (90 days) and by region (forever).
// Old data leaves by dropping a whole partition, never by DELETE.
// Nothing here may break the collection: every entry point logs its own failure and returns. The exception is writePoints:
// without its points a collection of a game must not reach the totals either.

const RAW_KEEP_MS = 48 * HOUR_MS
const HOURLY_KEEP_MS = 90 * DAY_MS
const FARM_ATTEMPTS = 6 // about 3 minutes after the 00:00 collection if the database answers: the ratings start at 00:10 and need the last hour
const FARM_RETRY_MS = 30_000
const WRITE_ATTEMPTS = 3
const WRITE_RETRY_MS = 10_000 // 20 s per game at most: even when every game fails, the collection ends before the next one

// Copies the collection just saved in servers: its servers are the ones last seen at this very moment ($2). There is no
// index on last_seen_at, so appid ($1) keeps the search within one game
const SAVE_POINTS_SQL = `
  WITH saved AS (
    INSERT INTO online_raw (recorded_at, server_id, players, bots, max_players)
    SELECT last_seen_at, id, LEAST(players, 32767), LEAST(bots, 32767), LEAST(max_players, 32767)
    FROM servers
    WHERE appid = $1 AND last_seen_at = $2
    ON CONFLICT DO NOTHING
    RETURNING 1
  )
  SELECT COUNT(*)::int AS count FROM saved`

const ROLL_SERVER_HOURS_SQL = `
  INSERT INTO online_hourly (hour, server_id, players_sum, bots_sum, players_max, samples)
  SELECT date_trunc('hour', recorded_at, 'UTC'), server_id, SUM(players), SUM(bots), MAX(players), COUNT(*)
  FROM online_raw
  WHERE recorded_at >= $1 AND recorded_at < $2
  GROUP BY 1, 2
  ON CONFLICT (server_id, hour) DO UPDATE SET
    players_sum = EXCLUDED.players_sum,
    bots_sum    = EXCLUDED.bots_sum,
    players_max = EXCLUDED.players_max,
    samples     = EXCLUDED.samples`

const gamesWith = (flag: 'copiesOnce' | 'dropFarms'): string => TRACKED_GAMES.filter((g) => g[flag]).map((g) => g.appid).join(', ')
const SLOT = `date_bin('15 minutes', r.recorded_at, '2000-01-01 00:00+00')`

// The points of [$1, $2) with their game and slot, and whether each one enters the totals of the game: not on an address
// marked at that slot (farm), and of the servers with one name of a copy network ($3 = parts of the names) only the
// middle one by players, the lower of two. The same rule as countedOnce in copies.ts. The name is the one stored now.
// marks: farm_marks or a subquery with its columns; appids: only these games
export const countedPointsSql = (points: string, marks = 'farm_marks', appids?: number[]): string => `
  SELECT appid, slot, region, players, farm, NOT farm AND (copy IS NULL OR i = (n + 1) / 2) AS counted
  FROM (
    SELECT *, row_number() OVER (PARTITION BY appid, slot, farm, copy ORDER BY players, ip COLLATE "C", query_port) AS i,
           count(*) OVER (PARTITION BY appid, slot, farm, copy) AS n
    FROM (
      SELECT s.appid, ${SLOT} AS slot, s.region, r.players, s.ip, s.query_port, m.ip IS NOT NULL AS farm,
             CASE WHEN s.appid IN (${gamesWith('copiesOnce')})
                   AND EXISTS (SELECT 1 FROM unnest($3::text[]) AS part WHERE strpos(s.name, part) > 0) THEN s.name END AS copy
      FROM ${points} r
      JOIN servers s ON s.id = r.server_id${appids ? ` AND s.appid IN (${appids.join(', ')})` : ''}
      LEFT JOIN ( -- marks of one address may touch or overlap: one row per slot
        SELECT DISTINCT appid, ip, slot
        FROM generate_series(date_bin('15 minutes', $1::timestamptz, '2000-01-01 00:00+00'), $2::timestamptz - INTERVAL '1 microsecond', INTERVAL '15 minutes') AS slot
        JOIN ${marks} marks ON marks.started_at <= slot AND slot < marks.until
      ) m ON m.appid = s.appid AND m.ip = s.ip AND m.slot = ${SLOT}
      WHERE r.recorded_at >= $1 AND r.recorded_at < $2
    ) points
  ) numbered`

// one collection of a game = one 15-minute slot. Not one recorded_at: a server listed by two games is stamped
// with the other game's time too, and that extra stamp would count as a collection.
// A slot with farms only is a collection with 0 players. In a game whose farms are not saved it has no points at all:
// there region_hourly knows that it happened
export const ROLL_GAME_HOURS_SQL = `
  WITH hours AS (
    SELECT appid, date_trunc('hour', slot, 'UTC') AS hour, SUM(players) AS players_sum, SUM(servers) AS servers_sum,
           MAX(players) AS players_max, COUNT(*) AS samples
    FROM (
      SELECT appid, slot, COALESCE(SUM(players) FILTER (WHERE counted), 0) AS players, COUNT(*) FILTER (WHERE counted) AS servers
      FROM (${countedPointsSql('online_raw')}) points
      GROUP BY 1, 2
    ) collections
    GROUP BY 1, 2
  ), regions AS (
    SELECT appid, hour, MAX(samples) AS samples FROM region_hourly
    WHERE appid IN (${gamesWith('dropFarms')}) AND hour >= $1 AND hour < $2
    GROUP BY 1, 2
  )
  INSERT INTO game_hourly (appid, hour, players_sum, servers_sum, players_max, samples)
  SELECT appid, hour, COALESCE(players_sum, 0), COALESCE(servers_sum, 0), COALESCE(players_max, 0), GREATEST(hours.samples, regions.samples)
  FROM hours FULL JOIN regions USING (appid, hour)
  ON CONFLICT (appid, hour) DO UPDATE SET
    players_sum = EXCLUDED.players_sum,
    servers_sum = EXCLUDED.servers_sum,
    players_max = EXCLUDED.players_max,
    samples     = EXCLUDED.samples`

const ROLL_DAYS_SQL = `
  INSERT INTO online_daily (day, server_id, players_sum, bots_sum, players_max, samples)
  SELECT (hour AT TIME ZONE 'UTC')::date, server_id, SUM(players_sum), SUM(bots_sum), MAX(players_max), SUM(samples)
  FROM online_hourly
  WHERE hour >= $1 AND hour < $2
  GROUP BY 1, 2
  ON CONFLICT (server_id, day) DO UPDATE SET
    players_sum = EXCLUDED.players_sum,
    bots_sum    = EXCLUDED.bots_sum,
    players_max = EXCLUDED.players_max,
    samples     = EXCLUDED.samples`

// One collection added to the hour of each map (region): $1 = its recorded_at, $2..$5 = the rows of placeTotals
const addPlacesSql = (table: string, column: string, type: string): string => `
  INSERT INTO ${table} AS t (hour, appid, ${column}, players_sum, servers_sum, players_max, samples)
  SELECT date_trunc('hour', $1::timestamptz, 'UTC'), appid, place, players, servers, players, 1
  FROM unnest($2::int[], $3::${type}[], $4::int[], $5::int[]) AS c (appid, place, players, servers)
  ON CONFLICT (appid, hour, ${column}) DO UPDATE SET
    players_sum = t.players_sum + EXCLUDED.players_sum,
    servers_sum = t.servers_sum + EXCLUDED.servers_sum,
    players_max = GREATEST(t.players_max, EXCLUDED.players_max),
    samples     = t.samples + 1`

const SET_STATE_SQL = `
  INSERT INTO storage_state (name, done_until) VALUES ($1, $2)
  ON CONFLICT (name) DO UPDATE SET done_until = EXCLUDED.done_until`

// set once the migrations have run: without the tables the calls below would only fill the log with errors.
// The points and their partitions do not wait for it: online_raw is older than any migration that can fail
let ready = false
export function enableStorage(): void {
  ready = true
}
export const storageReady = (): boolean => ready

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

// partitions this process has already seen, so a collection does not repeat the same DDL every 15 minutes
const known = new Set<string>()

async function createPartitions(parent: string, partitions: Partition[]): Promise<void> {
  for (const p of partitions) {
    if (known.has(p.name)) continue
    await AppDataSource.query(
      `CREATE TABLE IF NOT EXISTS ${p.name} PARTITION OF ${parent}
       FOR VALUES FROM ('${p.from.toISOString()}') TO ('${p.to.toISOString()}')`,
    )
    known.add(p.name)
  }
}

// A point or an hourly row can only be written into a partition that exists: make today's and the next one ahead
export async function ensurePartitions(now: Date): Promise<void> {
  try {
    await createPartitions('online_raw', dayPartitions('online_raw', now, new Date(now.getTime() + DAY_MS)))
    if (!ready) return
    await createPartitions('online_hourly', monthPartitions('online_hourly', now, new Date(now.getTime() + 31 * DAY_MS)))
    await createPartitions('map_hourly', monthPartitions('map_hourly', now, new Date(now.getTime() + 31 * DAY_MS)))
  } catch (err: unknown) {
    logger.error(`Storage: creating partitions failed: ${errorText(err)}`)
  }
}

// The points of one collection of one game, taken from servers. There is no other copy of them, so they are written also
// when the migrations failed, and a failed write is repeated. Throws when every attempt failed: the collection is lost
export async function writePoints(appid: number, recordedAt: Date): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    try {
      await createPartitions('online_raw', dayPartitions('online_raw', recordedAt, recordedAt))
      const [row] = await AppDataSource.query<Array<{ count: number }>>(SAVE_POINTS_SQL, [appid, recordedAt])
      return row.count
    } catch (err: unknown) {
      const text = `Storage: writing points of appid ${appid} failed (attempt ${attempt} of ${WRITE_ATTEMPTS}): ${errorText(err)}`
      if (attempt === WRITE_ATTEMPTS) throw new Error(text)
      logger.warn(text)
      await new Promise((resolve) => setTimeout(resolve, WRITE_RETRY_MS))
    }
  }
}

// Takes the parsed answer, not the stored points: the map is lost with the next collection, so this history does not
// depend on online_raw. A failure loses one collection of maps and regions together: samples stays lower for both,
// so the averages of the hour stay right. A region keeps its row when all its servers are farms or copies: the number
// of collections in an hour is the largest samples of its regions
export async function addPlaces(points: PlacePoint[], recordedAt: Date): Promise<void> {
  if (!ready) return
  const params = (rows: PlaceTotal<string | number>[]): unknown[] => [
    recordedAt,
    rows.map((r) => r.appid),
    rows.map((r) => r.place),
    rows.map((r) => r.players),
    rows.map((r) => r.servers),
  ]
  try {
    await AppDataSource.transaction(async (db) => {
      await db.query(addPlacesSql('map_hourly', 'map', 'text'), params(placeTotals(points.filter((p) => p.counted !== false), 'map')))
      await db.query(addPlacesSql('region_hourly', 'region', 'int'), params(placeTotals(points, 'region')))
    })
  } catch (err: unknown) {
    logger.error(`Storage: adding maps and regions failed: ${errorText(err)}`)
  }
}

async function readState(): Promise<Map<string, Date>> {
  const rows = await AppDataSource.query<Array<{ name: string; done_until: Date }>>(
    'SELECT name, done_until FROM storage_state',
  )
  return new Map(rows.map((r) => [r.name, r.done_until]))
}

// First run: the levels start at the first point collected, not at the current hour
async function loadState(now: Date): Promise<{ hourly: Date; daily: Date }> {
  let state = await readState()
  if (!state.has('hourly') || !state.has('daily')) {
    const [{ min }] = await AppDataSource.query<Array<{ min: Date | null }>>(
      'SELECT MIN(recorded_at) AS min FROM online_raw',
    )
    const origin = min ?? now
    await AppDataSource.query(
      `INSERT INTO storage_state (name, done_until) VALUES ('hourly', $1), ('daily', $2) ON CONFLICT (name) DO NOTHING`,
      [startOfHour(origin), startOfDay(origin)],
    )
    state = await readState()
  }
  return { hourly: state.get('hourly')!, daily: state.get('daily')! }
}

// Rolls every finished hour that is not rolled yet, a day of data per transaction. Returns how far the hours are done.
async function rollHours(from: Date, now: Date): Promise<Date> {
  const to = startOfHour(now)
  while (from.getTime() < to.getTime()) {
    const end = new Date(Math.min(from.getTime() + DAY_MS, to.getTime()))
    await createPartitions('online_hourly', monthPartitions('online_hourly', from, end))
    await AppDataSource.transaction(async (db) => {
      await db.query(ROLL_SERVER_HOURS_SQL, [from, end])
      await db.query(ROLL_GAME_HOURS_SQL, [from, end, COPY_NETWORKS])
      await db.query(SET_STATE_SQL, ['hourly', end])
    })
    logger.info(`Storage: hours rolled up to ${end.toISOString()}`)
    from = end
  }
  return from
}

// Rolls every day whose 24 hours are all rolled. Returns how far the days are done.
async function rollDays(from: Date, hoursDoneUntil: Date): Promise<Date> {
  const to = startOfDay(hoursDoneUntil)
  while (from.getTime() < to.getTime()) {
    const end = new Date(from.getTime() + DAY_MS)
    await AppDataSource.transaction(async (db) => {
      await db.query(ROLL_DAYS_SQL, [from, end])
      await db.query(SET_STATE_SQL, ['daily', end])
    })
    logger.info(`Storage: days rolled up to ${end.toISOString()}`)
    from = end
  }
  return from
}

async function dropExpired(parent: string, cutoff: Date): Promise<void> {
  const rows = await AppDataSource.query<Array<{ name: string }>>(
    `SELECT c.relname AS name
     FROM pg_inherits i
     JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = $1::regclass`,
    [parent],
  )
  for (const name of expiredPartitions(parent, rows.map((r) => r.name), cutoff)) {
    await AppDataSource.query(`DROP TABLE ${name}`)
    known.delete(name)
    logger.info(`Storage: dropped partition ${name}`)
  }
}

export async function runStorageJob(now: Date = new Date()): Promise<void> {
  if (!ready) return
  const startTime = Date.now()
  logger.info('--- Starting storage job ---')
  try {
    const state = await loadState(now)
    for (let i = 0; i < FARM_ATTEMPTS && !farmsSaved(); i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, FARM_RETRY_MS))
      await closeFarmDays(now)
    }
    // the hours wait, nothing is lost: points are not dropped before they are rolled up
    if (!farmsSaved()) throw new Error('farm marks of the last collections are not saved yet, hours are not rolled up')
    const hoursDoneUntil = await rollHours(state.hourly, now)
    const daysDoneUntil = await rollDays(state.daily, hoursDoneUntil)

    // a level is dropped only after the level above has taken its data
    const earlier = (a: number, b: Date): Date => new Date(Math.min(a, b.getTime()))
    await dropExpired('online_raw', earlier(now.getTime() - RAW_KEEP_MS, hoursDoneUntil))
    await dropExpired('online_hourly', earlier(now.getTime() - HOURLY_KEEP_MS, daysDoneUntil))
    await dropExpired('map_hourly', new Date(now.getTime() - HOURLY_KEEP_MS))

    logger.info(`--- Storage job completed in ${((Date.now() - startTime) / 1000).toFixed(2)}s ---`)
  } catch (err: unknown) {
    logger.error(`Storage job failed: ${errorText(err)}`)
  }
}
