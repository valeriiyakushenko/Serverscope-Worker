import 'reflect-metadata'
import 'dotenv/config'

import { AppDataSource } from '../config/database'
import { TRACKED_GAMES } from '../config/games'
import { DayRow, RankedV2, rankV2 } from '../services/rankingV2'
import { loadCollected, replaceRows, windowStartOf } from '../services/rankingV2Service'
import { DAY_MS } from '../services/storagePartitions'

// One-off: rating v2 for the days before it went live. Writes only server_rankings_v2 rows older than FIRST_LIVE_DAY:
// no places, no events, no penalty (the first live days had none either). Every game and day is one transaction that
// replaces its own rows, so a stopped run is simply started again.
//   node dist/scripts/backfillRankingsV2.js            counts only, nothing is written
//   node dist/scripts/backfillRankingsV2.js --write
//   node dist/scripts/backfillRankingsV2.js --undo     deletes the backfilled rows

const FIRST_DAY = Date.UTC(2026, 10, 26) // the first day with 7 whole days of history
const FIRST_LIVE_DAY = Date.UTC(2026, 11, 10)

// ranking, forecast and anomaly flags in index.ts
const NIGHT_LOCKS = [3, 4, 5]

// $1 = appid, $2 = window start, $3 = window end
const ROWS_SQL = `
  SELECT h.server_id AS "serverId", to_char(h.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
         SUM(h.players_sum)::int AS "playersSum", SUM(h.samples)::int AS samples
  FROM online_hourly h
  WHERE h.server_id IN (SELECT id FROM servers WHERE appid = $1) AND h.hour >= $2 AND h.hour < $3
  GROUP BY 1, 2`

export function backfillDays(): Date[] {
  return Array.from({ length: (FIRST_LIVE_DAY - FIRST_DAY) / DAY_MS }, (_, i) => new Date(FIRST_DAY + i * DAY_MS))
}

// The night jobs start at 00:10 UTC and are skipped, not delayed, when their lock is taken:
// the lock alone is not enough, the backfill must be gone long before they start
export function isSafeHour(now: Date): boolean {
  return now.getUTCHours() >= 3 && now.getUTCHours() < 23
}

// Servers with a point in the 48 hours before the day, that is in the last two days of the window:
// servers.last_seen_at knows only the present
export function seenServers(rows: DayRow[], dayStart: Date): Array<{ serverId: number }> {
  const since = new Date(dayStart.getTime() - 2 * DAY_MS).toISOString().slice(0, 10)
  return [...new Set(rows.filter((r) => r.day >= since).map((r) => r.serverId))].map((serverId) => ({ serverId }))
}

export async function rankPastDay(appid: number, dayStart: Date): Promise<RankedV2[] | null> {
  const collected = await loadCollected(appid, dayStart)
  const rows = await AppDataSource.query<DayRow[]>(ROWS_SQL, [appid, windowStartOf(dayStart), dayStart])
  return rankV2(collected, seenServers(rows, dayStart), rows, { hard: 0, soft: 0 })
}

async function backfill(write: boolean): Promise<void> {
  let total = 0
  for (const day of backfillDays()) {
    let count = 0
    for (const { appid } of TRACKED_GAMES) {
      if (!isSafeHour(new Date())) throw new Error('Too close to the night jobs, stopped. Run it again after 03:00 UTC')
      const ranked = await rankPastDay(appid, day)
      if (!ranked) throw new Error(`[appid:${appid}] ${day.toISOString()}: fewer than 5 usable days`)
      if (write) await AppDataSource.transaction((db) => replaceRows(db, appid, day, ranked))
      count += ranked.length
    }
    total += count
    console.log(`${day.toISOString().slice(0, 10)}: ${count} row(s) ${write ? 'saved' : 'calculated'}`)
  }
  console.log(`Total: ${total} row(s) ${write ? 'saved' : 'calculated, nothing written'}`)
}

async function undo(): Promise<void> {
  const [, count]: [unknown, number] = await AppDataSource.query(
    'DELETE FROM server_rankings_v2 WHERE calculated_at < $1', [new Date(FIRST_LIVE_DAY)],
  )
  console.log(`Deleted ${count} backfilled row(s)`)
}

async function main(): Promise<void> {
  const mode = process.argv[2]
  if (process.argv.length > 3 || (mode && mode !== '--write' && mode !== '--undo')) throw new Error(`Unknown arguments: ${process.argv.slice(2).join(' ')}`)
  if (!isSafeHour(new Date())) throw new Error('Run it between 03:00 and 23:00 UTC, away from the night jobs')

  await AppDataSource.initialize()
  const locks = AppDataSource.createQueryRunner() // PostgreSQL drops the locks itself when this connection closes
  try {
    if (mode) {
      for (const key of NIGHT_LOCKS) {
        const [{ ok }] = await locks.query('SELECT pg_try_advisory_lock($1) AS ok', [key])
        if (!ok) throw new Error(`A night job is running (lock ${key}), try later`)
      }
    }
    await (mode === '--undo' ? undo() : backfill(mode === '--write'))
  } finally {
    await locks.release()
    await AppDataSource.destroy()
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
