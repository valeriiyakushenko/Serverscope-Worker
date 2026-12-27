import 'reflect-metadata'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AppDataSource } from '../config/database'
import { FARM } from '../services/farms'
import { DAY_MS, HOUR_MS } from '../services/storagePartitions'
import { AddressHour, PastMarks, SlotRow, fits, hourTotals, lastSlots, marksToSave, run, write } from './excludeFarmsFromHistory'

const T = Date.UTC(2026, 11, 1)
const LIMITS = { maxPlayers: 65, manyServers: 100 }
const hour = (h: number, over: Partial<AddressHour> = {}): AddressHour => ({ ip: '192.0.2.1', hour: new Date(T + h * HOUR_MS), n: 4, servers: 4, players: 20, max: 9, ...over })
const spans = (p: PastMarks): unknown[] => [...p.spans.values()].map((m) => [m.ip, (m.start - T) / HOUR_MS, (m.until - T) / HOUR_MS, m.reason])

test('the past is marked by hourly means, from the start of the hour or from the midnight after a day', () => {
  const p = new PastMarks(LIMITS, Infinity)
  // 99.75 servers on average are not 100; the next hour has them
  p.addDay(new Date(T), [hour(1, { servers: 399, players: 2_000 }), hour(2, { servers: 400, players: 2_000 }), hour(3, { ip: '192.0.2.2', max: 66 })])
  // 12 hours of 20 servers with one player each
  p.addDay(new Date(T + DAY_MS), Array.from({ length: 12 }, (_, i) => hour(24 + i, { ip: '192.0.2.3', servers: 80, players: 80 })))
  assert.deepEqual(spans(p), [['192.0.2.1', 2, 170, 'many'], ['192.0.2.2', 3, 171, 'max'], ['192.0.2.3', 48, 216, 'day_one']])
  p.addDay(new Date(T + 2 * DAY_MS), [hour(50, { servers: 400, players: 2_000 })])
  assert.deepEqual(spans(p)[0], ['192.0.2.1', 2, 218, 'many']) // extended, not doubled
  const mark = [...p.spans.values()][0]
  assert.deepEqual([mark.slots, mark.servers, mark.players, mark.playersMax], [4, 400, 2_000, 9])
})

test('the past ends where the Worker starts to mark, and its marks end where those of the Worker start', () => {
  const p = new PastMarks(LIMITS, T + 5 * HOUR_MS)
  p.addDay(new Date(T), [hour(4, { max: 66 }), hour(4, { ip: '192.0.2.2', max: 66 }), hour(5, { ip: '192.0.2.3', max: 66 })])
  assert.equal(p.spans.size, 2)
  const own = [{ appid: 730, ip: '192.0.2.1', started_at: new Date(T + 6 * HOUR_MS) }, { appid: 240, ip: '192.0.2.2', started_at: new Date(T + 6 * HOUR_MS) }]
  const saved = marksToSave(new Map([[730, p]]), own, new Date(T + 5 * HOUR_MS))
  assert.deepEqual(saved.map((m) => [m.appid, m.ip, m.until - T]), [[730, '192.0.2.1', 6 * HOUR_MS], [730, '192.0.2.2', 4 * HOUR_MS + FARM.keepMs]])
  // a second run finds its own marks in the table: they do not cut themselves
  assert.deepEqual(marksToSave(new Map([[730, p]]), [...own, { appid: 730, ip: '192.0.2.1', started_at: new Date(T + 4 * HOUR_MS) }], new Date(T + 5 * HOUR_MS)), saved)
})

test('an hour is the sum of its collections, its largest collection, and only the collections its row covers', () => {
  const slot = (quarter: number, region: number, players: number): SlotRow => ({
    appid: 730, slot: new Date(T + quarter * HOUR_MS / 4), region, players, servers: 1, noFarmsPlayers: 0, noFarmsServers: 0, allPlayers: 0, allServers: 0,
  })
  const rows = [slot(0, 3, 50), slot(0, 1, 50), slot(1, 3, 70), slot(2, 3, 0), slot(3, 3, 5), slot(4, 3, 9)]
  const key = (r: SlotRow): string => String(Math.floor((r.slot.getTime() - T) / HOUR_MS))
  assert.deepEqual([...hourTotals(rows, key, 'players', 'servers')], [['0', { players: 175, servers: 5, max: 100 }], ['1', { players: 9, servers: 1, max: 9 }]])
  assert.deepEqual(lastSlots(rows, new Map([[`730 ${T}`, 2]])), [rows[3], rows[4]]) // the next hour has no rows by region
})

test('a stored hour fits its points with farms, without them, and without only a part of them', () => {
  assert.ok(fits(600_000, 600_000, 24_000, false)) // rolled up by the version before
  assert.ok(fits(24_000, 600_000, 24_000, true)) // by this one: the last hours before the end always are
  assert.ok(fits(31_000, 600_000, 24_000, true)) // by this one, without the marks of the past
  assert.ok(!fits(24_000, 600_000, 24_000, false))
  assert.ok(!fits(600_000, 500_000, 24_000, true)) // points are missing
  assert.ok(!fits(20_000, 600_000, 24_000, true))
})

test('the first save must start and end in the hour after the last one rolled up; a repeat may come later', async (t) => {
  const end = new Date(T)
  const change = { end, firstMark: end, marks: [], game: [], region: [], flags: [], flagDays: end, problems: [] }
  t.mock.timers.enable({ apis: ['Date'], now: T })
  let [saved, duringSave, repeat] = [false, 0, false]
  t.mock.method(AppDataSource, 'transaction', async (step: (db: unknown) => Promise<void>) => {
    saved = false
    await step({
      query: async (sql: string) => {
        if (sql.startsWith('INSERT INTO storage_state')) t.mock.timers.setTime(Date.now() + duringSave)
        if (sql.startsWith('SELECT 1 FROM storage_state')) return repeat ? [{}] : []
        return sql.includes('pg_try_advisory') ? [{ ok: true }] : [[], 0]
      },
    })
    saved = true
  })
  const at = async (minute: number, takes = 0): Promise<boolean> => {
    t.mock.timers.setTime(T + minute * 60_000)
    duringSave = takes * 60_000
    await write(change).catch((err: Error) => assert.match(err.message, /not written: the hours are not rolled up/))
    return saved
  }
  assert.equal(await at(10), true)
  assert.equal(await at(59, 2), false)
  assert.equal(await at(60), false)
  repeat = true
  assert.equal(await at(60), true)
})

test('nothing is written while a check fails, and an unknown option is refused', async (t) => {
  const log = t.mock.method(console, 'log', () => {})
  t.mock.method(AppDataSource, 'query', async (sql: string) => (sql.includes('MIN(day)') ? [{ first: null }] : []))
  const transaction = t.mock.method(AppDataSource, 'transaction', async () => {})
  await assert.rejects(run(['--write']), /not written/)
  assert.ok(log.mock.calls.some((c) => /^PROBLEM: the hours are not rolled up/.test(String(c.arguments[0]))))
  assert.ok(log.mock.calls.some((c) => c.arguments[0] === 'PROBLEM: COPY_NETWORKS is empty'))
  await assert.rejects(run(['--undo']), /nothing to undo/)
  await assert.rejects(run(['--wirte']), /usage/)
  assert.equal(transaction.mock.callCount(), 0)
})
