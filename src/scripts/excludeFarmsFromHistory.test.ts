import 'reflect-metadata'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AppDataSource } from '../config/database'
import { FARM } from '../services/farms'
import { SERIES_START } from '../services/forecastService'
import { DAY_MS, HOUR_MS } from '../services/storagePartitions'
import { AddressHour, PastMarks, SlotRow, checkRegions, fits, hourTotals, lastSlots, marksToSave, matches, run, write } from './excludeFarmsFromHistory'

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

test('a known total may be off by 1 %, a small one by a few players', () => {
  const near = (share: number): boolean => matches({ players: 100_000 * share, servers: 10_000 * share, max: 20_000 * share }, [100_000, 10_000, 20_000])
  assert.ok(near(1.004) && near(0.996))
  assert.ok(!near(1.02) && !near(0.98))
  assert.ok(matches({ players: 110, servers: 60, max: 25 }, [100, 50, 20]))
  assert.ok(!matches({ players: 111, servers: 50, max: 20 }, [100, 50, 20]))
  assert.ok(!matches({ players: 100, servers: 50, max: 26 }, [100, 50, 20]))
  assert.ok(!matches(undefined, [100]))
})

test('the regions of an hour add up to its game', () => {
  const slot = (region: number, players: number, servers: number, quarter = 0): SlotRow => ({
    appid: 730, slot: new Date(T + quarter * HOUR_MS / 4), region, players, servers, noFarmsPlayers: 0, noFarmsServers: 0, allPlayers: 0, allServers: 0,
  })
  const row = (region: number, players: number, servers: number, samples = 1) => ({
    old: { appid: 730, hour: new Date(T), region, players: 0, servers: 0, max: 0, samples, saved: false }, now: { players, servers, max: 0 },
  })
  const text = (sum: string): string => `730 ${new Date(T).toISOString()}: the regions add up to ${sum}, the game has 1000 / 100`
  const slots = [slot(3, 600, 60), slot(255, 400, 40)]
  const game = [row(0, 1_000, 100)]
  assert.deepEqual(checkRegions(slots, game, [row(3, 600, 60), row(255, 400, 40)]), { notes: [], problems: [] })
  assert.deepEqual(checkRegions(slots, game, [row(3, 601, 60), row(255, 400, 40)]).problems, [text('1001 / 100')])
  assert.deepEqual(checkRegions(slots, game, [row(3, 600, 60), row(255, 400, 39)]).problems, [text('1000 / 99')])
  // region 4 had no row in that hour: a few servers are noted, many are a problem
  assert.deepEqual(checkRegions([slot(3, 996, 98), slot(4, 4, 2)], game, [row(3, 996, 98)]), { notes: [text('996 / 98')], problems: [] })
  assert.deepEqual(checkRegions([slot(3, 900, 98), slot(4, 100, 2)], game, [row(3, 900, 98)]), { notes: [], problems: [text('900 / 98')] })
  // the regions began at the second collection of this hour; an hour without regions is not checked
  assert.deepEqual(checkRegions([slot(3, 600, 60, 1)], [row(0, 1_000, 100, 2)], [row(3, 600, 60)]), { notes: [], problems: [] })
  assert.deepEqual(checkRegions([], game, []), { notes: [], problems: [] })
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

test('regions that do not add up to their game are a problem of the whole run', async (t) => {
  const hour = new Date(SERIES_START)
  const row = { appid: 730, hour, region: 0, players: 150, servers: 2, max: 150, samples: 1, saved: false }
  const slot = { appid: 730, slot: hour, servers: 1, noFarmsPlayers: 0, noFarmsServers: 0, allServers: 1 }
  const log = t.mock.method(console, 'log', () => {})
  t.mock.method(AppDataSource, 'query', async (sql: string) => {
    if (sql.includes('FROM storage_state')) return [{ name: 'hourly', done_until: new Date(SERIES_START + HOUR_MS) }]
    if (sql.includes('MIN(day)')) return [{ first: null }]
    if (sql.includes('"allPlayers"')) return [{ ...slot, region: 3, players: 100, allPlayers: 100 }, { ...slot, region: 4, players: 50, allPlayers: 50 }]
    if (sql.includes('game_hourly_before_farms')) return [row]
    return sql.includes('region_hourly_before_farms') ? [{ ...row, region: 3 }] : []
  })
  await run([])
  assert.ok(log.mock.calls.some((c) => c.arguments[0] === `PROBLEM: 730 ${hour.toISOString()}: the regions add up to 100 / 1, the game has 150 / 2`))
})
