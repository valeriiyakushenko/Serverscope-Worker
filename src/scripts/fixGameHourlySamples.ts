import 'reflect-metadata'
import 'dotenv/config'
import { readFileSync } from 'node:fs'

import { AppDataSource } from '../config/database'

// One-off repair of game_hourly.samples in hours rolled up before the rollup counted 15-minute slots: a server listed
// by two games added an extra timestamp and pushed samples up to 8. Slots are recounted from online_records for every
// hour already rolled up; only samples changes, the sums keep the values of their rollup (and its servers.appid).
// Run it after the fixed rollup is deployed. The changed rows with their old samples go to stdout: keep them as backup.
//   node dist/scripts/fixGameHourlySamples.js > samples_before.json
//   node dist/scripts/fixGameHourlySamples.js --restore=samples_before.json

const FIX_SQL = `
  WITH slots AS (
    SELECT s.appid, date_trunc('hour', r.recorded_at, 'UTC') AS hour,
           COUNT(DISTINCT date_bin('15 minutes', r.recorded_at, '2000-01-01 00:00+00')) AS samples
    FROM online_records r
    JOIN servers s ON s.id = r.server_id
    WHERE r.recorded_at < (SELECT done_until FROM storage_state WHERE name = 'hourly')
    GROUP BY 1, 2
  ),
  changed AS (
    SELECT g.appid, g.hour, g.samples AS old_samples, f.samples AS new_samples
    FROM game_hourly g
    JOIN slots f USING (appid, hour)
    WHERE g.samples <> f.samples
  )
  UPDATE game_hourly g SET samples = c.new_samples
  FROM changed c
  WHERE g.appid = c.appid AND g.hour = c.hour
  RETURNING g.appid, g.hour, c.old_samples AS "oldSamples", c.new_samples AS "newSamples"`

const RESTORE_SQL = `
  UPDATE game_hourly g SET samples = b.samples
  FROM unnest($1::int[], $2::timestamptz[], $3::smallint[]) AS b(appid, hour, samples)
  WHERE g.appid = b.appid AND g.hour = b.hour`

interface Changed {
  appid: number
  hour: string
  oldSamples: number
  newSamples: number
}

async function main(): Promise<void> {
  await AppDataSource.initialize()
  const restore = process.argv.find((a) => a.startsWith('--restore='))?.slice('--restore='.length)

  if (restore) {
    const rows: Changed[] = JSON.parse(readFileSync(restore, 'utf8'))
    const [, count]: [unknown, number] = await AppDataSource.query(RESTORE_SQL, [
      rows.map((r) => r.appid),
      rows.map((r) => r.hour),
      rows.map((r) => r.oldSamples),
    ])
    console.error(`Restored samples of ${count} of ${rows.length} row(s)`)
  } else {
    // UPDATE ... RETURNING comes back from TypeORM as [rows, count]
    const [rows]: [Changed[], number] = await AppDataSource.query(FIX_SQL)
    console.log(JSON.stringify(rows))
    const [{ over }] = await AppDataSource.query(`SELECT COUNT(*)::int AS over FROM game_hourly WHERE samples > 4`)
    console.error(`Fixed samples of ${rows.length} row(s); rows with samples above 4 left: ${over}`)
  }

  await AppDataSource.destroy()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
