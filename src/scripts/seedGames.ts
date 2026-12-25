import 'reflect-metadata'
import 'dotenv/config'

import { AppDataSource } from '../config/database'
import { TRACKED_GAMES } from '../config/games'

async function main(): Promise<void> {
  await AppDataSource.initialize()
  await AppDataSource.runMigrations() // an empty database gets its tables here

  let inserted = 0
  let skipped = 0

  for (const game of TRACKED_GAMES) {
    const existing: Array<{ id: number }> = await AppDataSource.query(
      `SELECT id FROM games WHERE appid = $1`,
      [game.appid],
    )

    if (existing.length > 0) {
      console.log(`[appid:${game.appid}] ${game.name} — already exists, skipping`)
      skipped++
      continue
    }

    // players, servers and hourly_online are filled by the collection and the hourly jobs
    await AppDataSource.query('INSERT INTO games (appid, name) VALUES ($1, $2)', [game.appid, game.name])
    console.log(`[appid:${game.appid}] ${game.name} — inserted`)
    inserted++
  }

  console.log(`\nDone. Inserted: ${inserted}, skipped (already exist): ${skipped}`)
  await AppDataSource.destroy()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
