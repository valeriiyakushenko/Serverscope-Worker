import 'reflect-metadata'
import 'dotenv/config'

import { AppDataSource } from '../config/database'
import { runUpdateChartsJob, updateGameCharts } from '../jobs/updateGamesStats'

async function main(): Promise<void> {
  await AppDataSource.initialize()
  await runUpdateChartsJob()
  await updateGameCharts(new Date())
  await AppDataSource.destroy()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
