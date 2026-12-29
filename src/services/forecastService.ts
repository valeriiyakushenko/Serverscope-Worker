import { AppDataSource } from '../config/database'
import { TRACKED_GAMES } from '../config/games'
import { logger } from '../logger'
import { markedSql } from './farms'
import { Forecast, forecastSeries } from './forecast'
import { HOUR_MS, startOfHour } from './storagePartitions'

// Hours before this are a different process (gaps until 18.11, CS:S IP-farm filter on 18.11 07:00): spec 0.2
export const SERIES_START = Date.parse('2026-11-18T08:00:00Z')
const WINDOW_HOURS = 28 * 24
const TOP_SERVERS = 100
const CHUNK_SIZE = 500

// $1 = appid, $2 = first hour, $3 = end (exclusive). samples = collections of the hour that returned the game.
// shortcut: a collection cut short after a few points still counts (CS2, 01.12.2026 23:00, out of the window on
// 29.12); spec 0.3 drops a slot with less than half the usual points. Needs points per slot in the rollup
const GAME_SQL = `
  SELECT hour, players_sum::float8 AS players, samples FROM game_hourly
  WHERE appid = $1 AND hour >= $2 AND hour < $3`

// $1 = appid, $2 = how many, $3 = first forecast hour: the top of the latest rating v2 of the game. If today's rating
// failed, the older one can still hold an address marked since
const TOP_SQL = `
  SELECT s.id FROM server_rankings_v2 r JOIN servers s ON s.id = r.server_id
  WHERE r.appid = $1 AND r.rank <= $2 AND r.calculated_at = (SELECT max(calculated_at) FROM server_rankings_v2 WHERE appid = $1)
    AND NOT ${markedSql('s', '$3::timestamptz')}`

// $1 = server ids, $2 = first hour, $3 = end (exclusive)
const SERVER_SQL = `
  SELECT server_id AS id, hour, players_sum AS players FROM online_hourly
  WHERE server_id = ANY($1::int[]) AND hour >= $2 AND hour < $3`

interface Row {
  type: 'game' | 'server'
  id: number
  forecast: Forecast
}

async function forecastGame(appid: number, from: Date, to: Date): Promise<number> {
  const hours = (to.getTime() - from.getTime()) / HOUR_MS
  const index = (hour: Date): number => (hour.getTime() - from.getTime()) / HOUR_MS

  // collections per hour; 0 = Worker did not collect: no data, not 0 players
  const collected = new Array<number>(hours).fill(0)
  const game = new Array<number>(hours).fill(NaN)
  for (const r of await AppDataSource.query<Array<{ hour: Date; players: number; samples: number }>>(GAME_SQL, [appid, from, to])) {
    collected[index(r.hour)] = r.samples
    game[index(r.hour)] = r.players / r.samples
  }

  const top = (await AppDataSource.query<Array<{ id: number }>>(TOP_SQL, [appid, TOP_SERVERS, to])).map((r) => r.id)
  // a server without a row in an hour with collections had 0 players then
  const sums = new Map(top.map((id) => [id, new Array<number>(hours).fill(0)]))
  for (const r of await AppDataSource.query<Array<{ id: number; hour: Date; players: number }>>(SERVER_SQL, [top, from, to])) {
    sums.get(r.id)![index(r.hour)] = r.players
  }

  const rows: Row[] = forecastSeries(game).map((forecast) => ({ type: 'game', id: appid, forecast }))
  for (const [id, sum] of sums) {
    // each series takes tens of milliseconds of CPU: let the collection and the scheduler run in between
    await new Promise((resolve) => setImmediate(resolve))
    const y = sum.map((p, i) => (collected[i] > 0 ? p / collected[i] : NaN))
    for (const forecast of forecastSeries(y)) rows.push({ type: 'server', id, forecast })
  }

  // one transaction per game; a second run for the same hour replaces the rows
  await AppDataSource.transaction(async (db) => {
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const chunk = rows.slice(i, i + CHUNK_SIZE)
      const values = chunk.map((_, j) => `(${Array.from({ length: 8 }, (_, k) => `$${j * 8 + k + 1}`).join(', ')})`).join(', ')
      const flat = chunk.flatMap(({ type, id, forecast: f }) => [
        type, id, f.model, to, f.params?.[0] ?? null, f.params?.[1] ?? null, f.params?.[2] ?? null, f.players,
      ])
      await db.query(
        `INSERT INTO forecasts (series_type, series_id, model, made_at, alpha, beta, gamma, players)
         VALUES ${values}
         ON CONFLICT (series_type, series_id, model, made_at) DO UPDATE SET
           alpha = EXCLUDED.alpha, beta = EXCLUDED.beta, gamma = EXCLUDED.gamma, players = EXCLUDED.players`,
        flat,
      )
    }
  })
  logger.info(`[appid:${appid}] Forecasts saved: ${rows.length} (game and ${top.length} top server(s), ${hours} hours of history)`)
  return rows.length
}

export async function runForecastJob(): Promise<void> {
  const startTime = Date.now()
  logger.info('--- Starting forecast job ---')

  // forecasts start at the current hour; the hour before it must be rolled up, or the series ends short
  const to = startOfHour(new Date())
  const [state] = await AppDataSource.query<Array<{ done_until: Date }>>(`SELECT done_until FROM storage_state WHERE name = 'hourly'`)
  if (!state || state.done_until.getTime() < to.getTime()) {
    logger.warn(`Forecasts skipped: hours are rolled up only to ${state?.done_until.toISOString() ?? 'nothing'}`)
    return
  }

  let saved = 0
  for (const { appid, forecastStart = SERIES_START } of TRACKED_GAMES) {
    const from = new Date(Math.max(forecastStart, to.getTime() - WINDOW_HOURS * HOUR_MS))
    if (from.getTime() >= to.getTime()) {
      logger.info(`[appid:${appid}] Forecasts skipped: the series starts at ${from.toISOString()}, no hours yet`)
      continue
    }
    try {
      saved += await forecastGame(appid, from, to)
    } catch (err) {
      logger.error(`[appid:${appid}] Forecasts failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const duration = ((Date.now() - startTime) / 1000).toFixed(2)
  logger.info(`--- Forecast job completed in ${duration}s: ${saved} forecast(s) from ${to.toISOString()} ---`)
}
