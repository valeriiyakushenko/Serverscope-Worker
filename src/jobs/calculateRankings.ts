import { calculateDailyRankings } from '../services/rankingService'
import { calculateRankingsV2 } from '../services/rankingV2Service'
import { logger } from '../logger'

export async function runRankingJob(): Promise<void> {
  const startTime = Date.now()
  logger.info('--- Starting daily ranking job ---')

  await calculateDailyRankings()
  // v2 runs next to v1 only to be compared with it: a failure is logged and leaves v1 as saved
  await calculateRankingsV2().catch((err: unknown) => {
    logger.error(`Rating v2 failed: ${err instanceof Error ? err.message : String(err)}`)
  })

  const duration = ((Date.now() - startTime) / 1000).toFixed(2)
  logger.info(`--- Ranking job completed in ${duration}s ---`)
}
