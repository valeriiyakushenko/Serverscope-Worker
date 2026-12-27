import { AppDataSource } from '../config/database'
import { TRACKED_GAMES } from '../config/games'
import { logger } from '../logger'
import { recordAnomalies } from './eventService'
import { PointGroup, Rule, RULE_CLASS, SPIKE, SpikeHour, VERIFIED_SERVERS, dayRules, gameEvents, robustZ, spikeFlags } from './anomaly'
import { SERIES_START } from './forecastService'
import { DAY_MS, HOUR_MS, startOfDay } from './storagePartitions'

const BACKFILL_DAYS = 7 // the window of active flags: a first run (or a long stop) fills it at once
// rule d needs 336 hours before a checked hour; the game's z is also needed for the 23 hours before the day
// (a game-wide event late yesterday still covers the first hours of the day)
const HISTORY_HOURS = 24 * SPIKE.days + SPIKE.madHours + SPIKE.gameEventHours - 1
const CHUNK_SIZE = 500

export interface FlagRow {
  type: 'server' | 'game'
  id: number
  rule: Rule
  value: Record<string, number | string>
  reason: string
}

// $1 = day start, $2 = day end. Rules a-c need the limit of the same Steam answer as the players, so they read points.
// Grouped by (players, limit) so a day is ≈ 0.4 M rows instead of 2.6 M points. Exported for the measurement script.
export const POINTS_SQL = `
  SELECT r.server_id AS id, s.appid, r.players, r.max_players AS "maxPlayers", SUM(r.bots)::int AS bots, COUNT(*)::int AS count
  FROM online_raw r JOIN servers s ON s.id = r.server_id
  WHERE r.recorded_at >= $1 AND r.recorded_at < $2
  GROUP BY 1, 2, 3, 4`

// $1 = from, $2 = to. Spec 3.6: a server whose address is listed by two games gets two points per slot and a series
// that jumps between games; it is never flagged
const TWO_GAMES_SQL = `SELECT DISTINCT server_id AS id FROM online_hourly WHERE samples > 4 AND hour >= $1 AND hour < $2`

// $1 = appid, $2 = first hour, $3 = end (exclusive). samples = collections of the game that hour (0-4)
export const GAME_SQL = `SELECT hour, players_sum::float8 AS players, samples FROM game_hourly WHERE appid = $1 AND hour >= $2 AND hour < $3`

// $1 = appid, $2 = first hour, $3 = end, $4 = start of the checked day, $5 = players_sum a server needs over the 7 days
// before it (mean online ≥ 1). One row per server with its hours as arrays: 12 000 CS2 servers × 360 hours
const SERIES_SQL = `
  SELECT h.server_id AS id, array_agg((extract(epoch FROM h.hour) / 3600)::int) AS hours, array_agg(h.players_sum) AS sums
  FROM online_hourly h
  WHERE h.hour >= $2 AND h.hour < $3 AND h.server_id IN (
    SELECT w.server_id FROM online_hourly w JOIN servers s ON s.id = w.server_id
    WHERE s.appid = $1 AND w.hour >= $4::timestamptz - INTERVAL '7 days' AND w.hour < $4
    GROUP BY 1 HAVING SUM(w.players_sum) >= $5)
  GROUP BY 1`

const historyStart = (dayStart: Date): number => Math.max(SERIES_START, dayStart.getTime() - HISTORY_HOURS * HOUR_MS)
const hourText = (t: number): string => `${new Date(t).toISOString().slice(0, 13).replace('T', ' ')}:00 UTC`
const round = (x: number): number => Math.round(x * 100) / 100

// the first flagged hour of the day carries the numbers (spec 3.7), hours = how many hours of the day fired
function hourRow(type: 'server' | 'game', id: number, rule: Rule, hits: Array<Omit<SpikeHour, 'kind'>>, t0: number, label: string): FlagRow {
  const f = hits[0]
  const hour = hourText(t0 + f.hour * HOUR_MS)
  return {
    type, id, rule,
    value: { hour, y: round(f.y), E: round(f.E), sigma: round(f.sigma), z: round(f.z), hours: hits.length },
    reason: `${label}: ${round(f.y)} players against ${round(f.E)} expected at ${hour}`,
  }
}

export interface GameHour { hour: Date; players: number; samples: number }

// The game's own series up to the end of the checked day: its z, and the hours of the day where the game itself is off
export function gameSeries(appid: number, dayStart: Date, rows: GameHour[]): {
  from: number; n: number; day0: number; collected: number[]; z: number[]; flag: FlagRow | null
} {
  const from = historyStart(dayStart)
  const n = (dayStart.getTime() + DAY_MS - from) / HOUR_MS
  const day0 = n - 24 // index of the first hour of the checked day

  // collections per hour; 0 = Worker did not collect: no data, not 0 players
  const collected = new Array<number>(n).fill(0)
  const game = new Array<number>(n).fill(NaN)
  for (const r of rows) {
    const i = (r.hour.getTime() - from) / HOUR_MS
    if (i < 0 || i >= n) continue
    collected[i] = r.samples
    game[i] = r.players / r.samples
  }
  const g = robustZ(game, day0 - SPIKE.gameEventHours + 1)
  const hits = []
  for (let h = day0; h < n; h++) {
    if (Math.abs(g.z[h]) >= SPIKE.gameAnomalyZ) hits.push({ hour: h, y: game[h], E: g.E[h], sigma: g.sigma[h], z: g.z[h] })
  }
  return { from, n, day0, collected, z: g.z, flag: hits.length > 0 ? hourRow('game', appid, 'game_anomaly', hits, from, 'Game online') : null }
}

async function flagGame(appid: number, dayStart: Date, points: Map<number, { appid: number; groups: PointGroup[] }>, skip: Set<number>): Promise<FlagRow[]> {
  const dayEnd = new Date(dayStart.getTime() + DAY_MS)
  const day = dayStart.toISOString().slice(0, 10)
  const hours = await AppDataSource.query<GameHour[]>(GAME_SQL, [appid, new Date(historyStart(dayStart)), dayEnd])
  const { from, n, day0, collected, z, flag } = gameSeries(appid, dayStart, hours)
  const collectedDay = collected.slice(day0).reduce((a, b) => a + b, 0)
  if (collectedDay === 0) return []
  const rows: FlagRow[] = []

  // rules a-c
  for (const [id, s] of points) {
    if (s.appid !== appid || skip.has(id)) continue
    const d = dayRules(appid, s.groups, collectedDay)
    if (d.cap) rows.push({
      type: 'server', id, rule: 'cap',
      value: { over_points: d.overPoints, players_max: d.overPlayersMax, max_players: d.overLimit },
      reason: `Players over the limit: up to ${d.overPlayersMax} with a limit of ${d.overLimit}, ${d.overPoints} collections on ${day}`,
    })
    if (d.flat) rows.push({
      type: 'server', id, rule: 'flat',
      value: { p_min: d.pMin, p_max: d.pMax, points: d.points },
      reason: `Flat online: ${d.pMin === d.pMax ? d.pMin : `${d.pMin}–${d.pMax}`} players in ${d.points} of ${collectedDay} collections on ${day}`,
    })
    if (d.bots) rows.push({
      type: 'server', id, rule: 'bots',
      value: { share: round(d.botShare), bots_mean: round(d.botsMean) },
      reason: `Bots: ${Math.round(100 * d.botShare)}% of online on ${day}`,
    })
  }

  // rule d: the game's own z tells a game-wide event from a server's spike
  if (flag) rows.push(flag)
  const event = gameEvents(z)

  const weekSlots = collected.slice(Math.max(0, day0 - 24 * SPIKE.days), day0).reduce((a, b) => a + b, 0)
  const series = await AppDataSource.query<Array<{ id: number; hours: number[]; sums: number[] }>>(
    SERIES_SQL, [appid, new Date(from), dayEnd, dayStart, weekSlots],
  )
  const firstHour = from / HOUR_MS
  for (const [k, s] of series.entries()) {
    if (skip.has(s.id)) continue
    // a CS2 day is ≈ 12 000 series: let the 00:15 collection and the scheduler run in between
    if (k % 200 === 0) await new Promise((resolve) => setImmediate(resolve))
    // an hour with collections and no row is 0 players
    const sum = new Array<number>(n).fill(0)
    s.hours.forEach((h, j) => { sum[h - firstHour] = s.sums[j] })
    const y = sum.map((p, i) => (collected[i] > 0 ? p / collected[i] : NaN))
    const hits = spikeFlags(y, event, day0)
    const up = hits.filter((f) => f.kind === 'spike_up')
    const drop = hits.filter((f) => f.kind === 'drop')
    if (up.length > 0) rows.push(hourRow('server', s.id, 'spike_up', up, from, 'Spike'))
    if (drop.length > 0) rows.push(hourRow('server', s.id, 'drop', drop, from, 'Drop'))
  }
  return rows
}

async function flagDay(dayStart: Date): Promise<boolean> {
  const dayEnd = new Date(dayStart.getTime() + DAY_MS)
  const twoGames = await AppDataSource.query<Array<{ id: number }>>(
    TWO_GAMES_SQL, [new Date(dayStart.getTime() - 2 * BACKFILL_DAYS * DAY_MS), dayEnd],
  )
  const skip = new Set([...VERIFIED_SERVERS, ...twoGames.map((r) => r.id)])

  const points = new Map<number, { appid: number; groups: PointGroup[] }>()
  for (const r of await AppDataSource.query<Array<PointGroup & { id: number; appid: number }>>(POINTS_SQL, [dayStart, dayEnd])) {
    const s = points.get(r.id) ?? { appid: r.appid, groups: [] }
    s.groups.push(r)
    points.set(r.id, s)
  }

  const day = dayStart.toISOString().slice(0, 10) // a Date would be cast to date in the local time zone of Node
  // points live 48 hours, hours 90 days: a day flagged later than that gets rule d only
  if (points.size === 0) logger.warn(`Anomaly flags for ${day}: no points left, rules cap, flat and bots are not checked`)
  const rows: FlagRow[] = []
  let failed = false
  for (const { appid } of TRACKED_GAMES) {
    try {
      rows.push(...await flagGame(appid, dayStart, points, skip))
    } catch (err) {
      failed = true
      logger.error(`[appid:${appid}] Anomaly flags failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // one transaction per day; a second run for the same day replaces its rows
  await AppDataSource.transaction(async (db) => {
    await db.query('DELETE FROM anomaly_flags WHERE day = $1', [day])
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const chunk = rows.slice(i, i + CHUNK_SIZE)
      const values = chunk.map((_, j) => `(${Array.from({ length: 7 }, (_, k) => `$${j * 7 + k + 1}`).join(', ')})`).join(', ')
      const flat = chunk.flatMap((r) => [r.type, r.id, day, r.rule, RULE_CLASS[r.rule], JSON.stringify(r.value), r.reason])
      await db.query(`INSERT INTO anomaly_flags (series_type, series_id, day, rule, cls, value, reason) VALUES ${values}`, flat)
    }
    // a day with a failed game is written but not marked done: the next run computes it again
    if (!failed) await db.query(
      `INSERT INTO storage_state (name, done_until) VALUES ('flags', $1) ON CONFLICT (name) DO UPDATE SET done_until = EXCLUDED.done_until`,
      [dayEnd],
    )
  })
  const count = (rule: Rule): number => rows.filter((r) => r.rule === rule).length
  logger.info(`Anomaly flags for ${day}: cap ${count('cap')}, flat ${count('flat')}, bots ${count('bots')}, `
    + `spike_up ${count('spike_up')}, drop ${count('drop')}, game_anomaly ${count('game_anomaly')}`)
  if (!failed) await recordAnomalies(day) // a failed day is computed again tomorrow and would repeat its events
  return !failed
}

// Flags every whole UTC day after the last flagged one, at most the last 7 days.
export async function runFlagsJob(): Promise<void> {
  const startTime = Date.now()
  logger.info('--- Starting anomaly flags job ---')

  const today = startOfDay(new Date())
  const state = new Map((await AppDataSource.query<Array<{ name: string; done_until: Date }>>(
    `SELECT name, done_until FROM storage_state WHERE name IN ('hourly', 'flags')`,
  )).map((r) => [r.name, r.done_until.getTime()]))
  const hourly = state.get('hourly') ?? 0
  if (hourly < today.getTime()) {
    logger.warn(`Anomaly flags skipped: hours are rolled up only to ${hourly ? new Date(hourly).toISOString() : 'nothing'}`)
    return
  }

  const first = Math.max(state.get('flags') ?? 0, today.getTime() - BACKFILL_DAYS * DAY_MS)
  let days = 0
  for (let t = first; t < today.getTime(); t += DAY_MS) {
    days++
    if (!await flagDay(new Date(t))) break // later days would move the mark past the failed one
  }

  const duration = ((Date.now() - startTime) / 1000).toFixed(2)
  logger.info(`--- Anomaly flags job completed in ${duration}s: ${days} day(s) ---`)
}
