import { AppDataSource } from '../config/database'
import { logger } from '../logger'

// Both queries: $1 = now, the window is the 24 whole hours before it. Exported for the measurement script.
export const GAME_CHARTS_SQL = `
    SELECT
      g.appid,
      jsonb_agg(COALESCE(ROUND(h.players_sum::numeric / h.samples)::int, 0) ORDER BY hs.slot_start) AS hourly_online
    FROM games g
    CROSS JOIN generate_series(
      date_trunc('hour', $1::timestamptz) - INTERVAL '24 hours',
      date_trunc('hour', $1::timestamptz) - INTERVAL '1 hour',
      INTERVAL '1 hour'
    ) AS hs (slot_start)
    LEFT JOIN game_hourly h ON h.appid = g.appid AND h.hour = hs.slot_start
    GROUP BY g.appid`

export const SERVER_CHARTS_SQL = `
    WITH
    period AS (
      SELECT
        date_trunc('hour', $1::timestamptz) - INTERVAL '24 hours' AS period_start,
        date_trunc('hour', $1::timestamptz)                      AS period_end
    ),
    hourly_slots AS (
      SELECT generate_series(period_start, period_end - INTERVAL '1 hour', INTERVAL '1 hour') AS slot_start
      FROM period
    ),
    active_servers AS (
      SELECT DISTINCT r.server_id
      FROM online_raw r
      JOIN period ON r.recorded_at >= period.period_start AND r.recorded_at < period.period_end
    ),
    bucketed AS (
      SELECT
        r.server_id,
        date_trunc('hour', r.recorded_at) AS hour,
        -- empty servers are not collected, so a slot without a point counts as 0: divide by the 4 collections per hour, not AVG
        (SUM(r.players) / 4.0)::int       AS avg_players
      FROM online_raw r
      JOIN period ON r.recorded_at >= period.period_start AND r.recorded_at < period.period_end
      GROUP BY r.server_id, date_trunc('hour', r.recorded_at)
    )
    SELECT
      a.server_id,
      jsonb_agg(COALESCE(b.avg_players, 0) ORDER BY hs.slot_start) AS hourly_online
    FROM active_servers a
    CROSS JOIN hourly_slots hs
    LEFT JOIN bucketed b ON b.server_id = a.server_id AND b.hour = hs.slot_start
    GROUP BY a.server_id`

// Runs after the hourly rollup. If the last hour is not rolled up, the old charts stay: it would look like 0 players
export async function updateGameCharts(now: Date): Promise<void> {
  const [, updated]: [unknown, number] = await AppDataSource.query(
    `UPDATE games SET hourly_online = gg.hourly_online, updated_at = $1
     FROM (${GAME_CHARTS_SQL}) gg
     WHERE games.appid = gg.appid
       AND (SELECT done_until FROM storage_state WHERE name = 'hourly') >= date_trunc('hour', $1::timestamptz)`,
    [now],
  )
  if (updated > 0) logger.info('Game hourly_online updated')
  else logger.warn('Game charts not updated: the last hour is not rolled up')
}

export async function updateServerCharts(now: Date): Promise<void> {
  await AppDataSource.query(
    `UPDATE servers SET hourly_online = sg.hourly_online
     FROM (${SERVER_CHARTS_SQL}) sg
     WHERE servers.id = sg.server_id`,
    [now],
  )
}

export async function runUpdateChartsJob(): Promise<void> {
  const startTime = Date.now()
  logger.info('--- Starting charts update job ---')

  const now = new Date()

  await updateServerCharts(now)
  // servers with no point in the 24h window are skipped above and would keep their last sparkline forever
  await AppDataSource.query(
    `UPDATE servers SET hourly_online = '[]'::jsonb
     WHERE last_seen_at < date_trunc('hour', $1::timestamptz) - INTERVAL '24 hours' AND hourly_online <> '[]'::jsonb`,
    [now],
  )

  const duration = ((Date.now() - startTime) / 1000).toFixed(2)
  logger.info(`--- Charts update complete in ${duration}s ---`)
}
