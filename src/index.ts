import 'reflect-metadata'
import 'dotenv/config'

import { COPY_NETWORKS } from './config/copyNetworks'
import { AppDataSource } from './config/database'
import { runCollectJob } from './jobs/collectServers'
import { runRankingJob } from './jobs/calculateRankings'
import { runForecastJob } from './services/forecastService'
import { runFlagsJob } from './services/anomalyService'
import { runFastGrowingJob } from './services/fastGrowingService'
import { calculateRankingsV2 } from './services/rankingV2Service'
import { runUpdateChartsJob, updateGameCharts } from './jobs/updateGamesStats'
import { deleteOldEvents } from './services/eventService'
import { enableStorage, runStorageJob, storageReady } from './services/storageService'
import { logger } from './logger'
import { schedule } from './schedule'

const LOCK_COLLECT = 1
const LOCK_STORAGE = 2
const LOCK_RANKING = 3
const LOCK_FORECAST = 4
const LOCK_FLAGS = 5
const LOCK_FAST_GROWING = 6

// Session-level advisory lock: skips the run if another process (or a still-running previous run) holds it.
// Lock and unlock must go through the same connection; PostgreSQL drops the lock itself if the connection dies.
async function withLock(key: number, name: string, job: () => Promise<void>): Promise<void> {
  const runner = AppDataSource.createQueryRunner()
  await runner.connect()
  try {
    const [{ ok }] = await runner.query('SELECT pg_try_advisory_lock($1) AS ok', [key])
    if (!ok) {
      logger.warn(`${name}: already running elsewhere, skipped`)
      return
    }
    try {
      await job()
    } finally {
      await runner.query('SELECT pg_advisory_unlock($1)', [key])
    }
  } finally {
    await runner.release()
  }
}

async function bootstrap(): Promise<void> {
  logger.info('Starting serverscope worker...')

  await AppDataSource.initialize()
  logger.info('Database connection established')

  if (COPY_NETWORKS.length === 0) logger.warn('COPY_NETWORKS is empty: every copy of a server is counted')

  // A failed migration must not stop the collection: missed 15-minute points cannot be collected later.
  // Points keep going to online_raw; the rollups and what reads them (charts, rankings) wait for the next start.
  try {
    const applied = await AppDataSource.runMigrations()
    if (applied.length > 0) logger.info(`Migrations applied: ${applied.map((m) => m.name).join(', ')}`)
    enableStorage()
  } catch (err: unknown) {
    logger.error(`Migrations failed, only points are saved until the next start: ${err instanceof Error ? err.message : String(err)}`)
  }

  // server charts run at the end of the hourly collection under its lock: on their own schedule a slow collection
  // overlaps them and both write the same servers rows (deadlocks)
  schedule('*/15 * * * *', () => {
    const hourly = new Date().getUTCMinutes() === 0 // taken at start: a slow collection can cross the minute
    withLock(LOCK_COLLECT, 'collect', async () => {
      await runCollectJob()
      if (hourly && storageReady()) {
        await runUpdateChartsJob().catch((err: unknown) => {
          logger.error(`Charts job failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    })
      // rollups do not write servers rows, so they run after the collect lock is released:
      // a long first run (the whole history) must not make the next collection skip its slot
      .then(() => (hourly ? withLock(LOCK_STORAGE, 'storage', async () => {
        await runStorageJob()
        // read the hour just rolled up; they write only games, one statement, so the collect lock is not needed
        await updateGameCharts(new Date()).catch((err: unknown) => {
          logger.error(`Game charts failed: ${err instanceof Error ? err.message : String(err)}`)
        })
        await deleteOldEvents()
      }) : undefined))
      .catch((err: unknown) => {
        logger.error(`Scheduled collect job failed: ${err instanceof Error ? err.message : String(err)}`)
      })
  })

  // Every step runs also when the one before it failed.
  schedule('10 0 * * *', () => {
    // v1 first: its window ends at the hour it starts in, and the flags can take minutes
    withLock(LOCK_RANKING, 'ranking', runRankingJob)
      .catch((err: unknown) => {
        logger.error(`Scheduled ranking job failed: ${err instanceof Error ? err.message : String(err)}`)
      })
      .then(() => withLock(LOCK_FLAGS, 'anomaly flags', runFlagsJob))
      .catch((err: unknown) => {
        logger.error(`Scheduled anomaly flags job failed: ${err instanceof Error ? err.message : String(err)}`)
      })
      // rating v2 gives the places on the site. It takes yesterday's flags; without them, the flags of the days before
      .then(() => withLock(LOCK_RANKING, 'rating v2', calculateRankingsV2))
      .catch((err: unknown) => {
        logger.error(`Scheduled rating v2 job failed: ${err instanceof Error ? err.message : String(err)}`)
      })
      // forecasts take the top-100 of today's rating v2
      .then(() => withLock(LOCK_FORECAST, 'forecast', runForecastJob))
      .catch((err: unknown) => {
        logger.error(`Scheduled forecast job failed: ${err instanceof Error ? err.message : String(err)}`)
      })
      // needs the flags only, but goes last: nothing else waits for it
      .then(() => withLock(LOCK_FAST_GROWING, 'fast growing', runFastGrowingJob))
      .catch((err: unknown) => {
        logger.error(`Scheduled fast growing job failed: ${err instanceof Error ? err.message : String(err)}`)
      })
  }, { timezone: 'UTC' })

  // cleanup (runCleanupJob) is not scheduled: raw 15-minute points are kept until the storage schema is reworked

  logger.info('Cron jobs scheduled: collect */15 * * * * (charts and storage rollups after the :00 run), ranking, anomaly flags, rating v2, forecasts and fast growing servers 10 0 * * * (UTC). Worker is running...')
}

bootstrap().catch((err: unknown) => {
  logger.error(`Failed to start worker: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
