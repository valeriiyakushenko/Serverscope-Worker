import 'reflect-metadata'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AppDataSource } from '../config/database'
import { VERIFIED_SERVERS } from './anomaly'
import { runFlagsJob } from './anomalyService'
import { DAY_MS, HOUR_MS, startOfDay } from './storagePartitions'

test('a server checked by hand gets no flag from any rule, the same server without the check does', async (t) => {
  const APPID = 4000
  const ids = [...VERIFIED_SERVERS, 999_999_999]
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 19, 0, 12) })
  const today = startOfDay(new Date()).getTime()

  // every server: 96 collections of 163 players with a limit of 128, five bots per player, and a jump from 10 players the day before
  t.mock.method(AppDataSource, 'query', async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM storage_state')) return [
      { name: 'hourly', done_until: new Date(today) }, { name: 'flags', done_until: new Date(today - DAY_MS) },
    ]
    if (sql.includes('FROM online_raw')) return ids.map((id) => ({ id, appid: APPID, players: 163, maxPlayers: 128, bots: 5 * 163 * 96, count: 96 }))
    if (params[0] !== APPID) return []
    const from = (params[1] as Date).getTime()
    const hours = Array.from({ length: (today - from) / HOUR_MS }, (_, i) => from + i * HOUR_MS)
    if (sql.includes('FROM game_hourly')) return hours.map((h) => ({ hour: new Date(h), players: 40_000, samples: 4 }))
    return ids.map((id) => ({ id, hours: hours.map((h) => h / HOUR_MS), sums: hours.map((h) => (h < today - DAY_MS ? 40 : 652)) }))
  })
  const written: string[] = []
  const db = {
    query: async (sql: string, params: unknown[]) => {
      if (!sql.startsWith('INSERT INTO anomaly_flags')) return
      for (let i = 0; i < params.length; i += 7) written.push(`${params[i + 1]} ${params[i + 3]}`)
    },
  }
  t.mock.method(AppDataSource, 'transaction', async (run: (db: unknown) => Promise<void>) => run(db))

  await runFlagsJob()

  assert.ok(VERIFIED_SERVERS.includes(12256))
  assert.deepEqual(written.sort(), ['999999999 bots', '999999999 cap', '999999999 flat', '999999999 spike_up'])
})
