import 'reflect-metadata'
import { TestContext, test } from 'node:test'
import assert from 'node:assert/strict'

import { AppDataSource } from '../config/database'
import { HOUR_MS } from './storagePartitions'
import { enableStorage, ensurePartitions, runStorageJob, writePoints } from './storageService'

// Partitions already created are remembered by the process, so every test takes its own days
const at = (day: number, ms = 0): Date => new Date(Date.UTC(2026, 11, day) + ms)

// fail: the number of statements with this text that end with an error
function fakeDb(t: TestContext, fail: { text: string; times: number } = { text: '', times: 0 }): { sql: string[]; waits: number[]; state: Map<string, Date> } {
  const sql: string[] = []
  const waits: number[] = []
  const state = new Map<string, Date>()
  const query = async (text: string, p: any[] = []): Promise<unknown> => {
    sql.push(text)
    if (fail.times > 0 && text.includes(fail.text)) {
      fail.times--
      throw new Error('no connection')
    }
    if (text.includes('INSERT INTO online_raw')) return [{ count: p[0] }]
    if (text.includes('MIN(recorded_at)')) return [{ min: at(20, HOUR_MS / 4) }]
    if (text.includes(`VALUES ('hourly', $1), ('daily', $2)`)) state.set('hourly', p[0]).set('daily', p[1])
    else if (text.includes('INSERT INTO storage_state')) state.set(p[0], p[1])
    if (text.startsWith('SELECT name, done_until')) return [...state].map(([name, done_until]) => ({ name, done_until }))
    return []
  }
  t.mock.method(AppDataSource, 'query', query)
  t.mock.method(AppDataSource, 'transaction', async (run: (db: unknown) => Promise<void>) => run({ query }))
  t.mock.method(globalThis, 'setTimeout', (f: () => void, ms: number) => { waits.push(ms); setImmediate(f) })
  return { sql, waits, state }
}
const created = (sql: string[]): string[] => sql.flatMap((s) => /CREATE TABLE IF NOT EXISTS (\w+)/.exec(s)?.[1] ?? [])

// goes first: nothing switches the storage off again
test('before the migrations have run, points get their partitions and are saved, and nothing else is', async (t) => {
  const { sql } = fakeDb(t)
  await ensurePartitions(at(1))
  assert.deepEqual(created(sql), ['online_raw_20261201', 'online_raw_20261202'])
  assert.equal(await writePoints(730, at(1)), 730)
  const before = sql.length
  await runStorageJob(at(1, HOUR_MS))
  assert.equal(sql.length, before)
})

test('a failed write is repeated, and a write that did not fail is not', async (t) => {
  const { sql, waits } = fakeDb(t, { text: 'INSERT INTO online_raw', times: 2 })
  assert.equal(await writePoints(240, at(5)), 240)
  assert.equal(sql.filter((s) => s.includes('INSERT INTO online_raw')).length, 3)
  assert.deepEqual(waits, [10_000, 10_000])
  await writePoints(240, at(5, HOUR_MS / 4))
  assert.equal(sql.filter((s) => s.includes('INSERT INTO online_raw')).length, 4)
})

test('a write that always fails throws after the last attempt', async (t) => {
  const { sql, waits } = fakeDb(t, { text: 'INSERT INTO online_raw', times: Infinity })
  await assert.rejects(writePoints(240, at(7)), /points of appid 240 failed \(attempt 3 of 3\): no connection/)
  assert.equal(sql.filter((s) => s.includes('INSERT INTO online_raw')).length, 3)
  assert.equal(waits.length, 2)
})

test('a partition that was not created in time is created by the write, also for the last moment of a day', async (t) => {
  const { sql } = fakeDb(t, { text: 'CREATE TABLE', times: 2 })
  await ensurePartitions(at(10)) // logs the failure, the collection goes on
  assert.equal(await writePoints(10, new Date(at(11).getTime() - 1)), 10)
  assert.deepEqual(created(sql), ['online_raw_20261210', 'online_raw_20261210', 'online_raw_20261210'])
})

test('the first rollup starts at the first stored point and reads nothing but the tiers', async (t) => {
  const { sql, state } = fakeDb(t)
  enableStorage()
  await ensurePartitions(at(20))
  assert.ok(created(sql).includes('online_hourly_202612'))
  await runStorageJob(at(20, 2 * HOUR_MS))
  assert.ok(sql.some((s) => s.includes('MIN(recorded_at) AS min FROM online_raw')))
  assert.ok(sql.some((s) => s.includes('INSERT INTO online_hourly')))
  assert.deepEqual([state.get('hourly'), state.get('daily')], [at(20, 2 * HOUR_MS), at(20)])
  assert.ok(sql.every((s) => !s.includes('online_records')))
})
