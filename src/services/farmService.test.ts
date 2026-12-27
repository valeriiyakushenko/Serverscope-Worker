import 'reflect-metadata'
import { TestContext, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import axios from 'axios'

import { AppDataSource } from '../config/database'
import { FarmLimits, TRACKED_GAMES } from '../config/games'
import { runCollectJob } from '../jobs/collectServers'
import { closeFarmDays, recordFarms } from './farmService'
import { AddressCount, FARM, StoredMark } from './farms'
import { DAY_MS, HOUR_MS } from './storagePartitions'
import { enableStorage } from './storageService'

const REF = join(__dirname, '../../test-reference')
const csv = (name: string): string[][] => readFileSync(join(REF, name), 'utf8').trim().split('\n').slice(1).map((line) => line.split(','))
const limitsOf = (appid: number): FarmLimits => TRACKED_GAMES.find((g) => g.appid === appid)!.farmLimits!

interface DayRow { appid: number; ip: string; day: number; slots: number; servers: number; players: number }
type MarkRow = Omit<StoredMark, 'start' | 'until'> & { appid: number; started_at: Date; until: Date }

// The two tables in memory with the statements of the service; a transaction that throws leaves them as they were
function fakeTables(t: TestContext): {
  days: () => DayRow[]; marks: () => MarkRow[]; games: Map<number, unknown[]>; failOn: (part: string | null) => void
} {
  let days = new Map<string, DayRow>()
  let marks = new Map<string, MarkRow>()
  const games = new Map<number, unknown[]>()
  let failing: string | null = null

  const query = async (sql: string, p: any[] = []): Promise<unknown> => {
    if (failing !== null && sql.includes(failing)) throw new Error('no table')
    if (sql.startsWith('SET LOCAL')) return []
    if (sql.startsWith('DELETE FROM farm_days')) {
      const gone = [...days].filter(([, r]) => r.day < Date.parse(p[0]))
      for (const [key] of gone) days.delete(key)
      return [gone.map(([, r]) => r), gone.length]
    }
    if (sql.startsWith('INSERT INTO farm_days')) {
      const [appid, day, ips, servers, players] = p
      ips.forEach((ip: string, i: number) => {
        const key = `${appid} ${ip} ${day}`
        const old = days.get(key) ?? { slots: 0, servers: 0, players: 0 }
        days.set(key, { appid, ip, day: Date.parse(day), slots: old.slots + 1, servers: old.servers + servers[i], players: old.players + players[i] })
      })
      return []
    }
    if (sql.includes('FROM farm_marks')) {
      return [...marks.values()].filter((m) => m.appid === p[0] && m.until >= p[1]).sort((a, b) => +a.started_at - +b.started_at)
    }
    if (sql.startsWith('INSERT INTO farm_marks')) {
      for (const { startedAt, until, ...m } of JSON.parse(p[1])) {
        marks.set(`${p[0]} ${m.ip} ${startedAt}`, { ...m, appid: p[0], started_at: new Date(startedAt), until: new Date(until) })
      }
      return []
    }
    if (sql.startsWith('UPDATE games SET farm_servers = $1')) return games.set(p[2], [p[0], p[1]])
    if (sql.startsWith('UPDATE games SET farm_servers = NULL')) return games.set(p[0], [null, null])
    throw new Error(`unexpected query: ${sql}`)
  }
  t.mock.method(AppDataSource, 'transaction', async (run: (db: unknown) => Promise<void>) => {
    const before = [new Map(days), new Map(marks)] as const
    const statements: string[] = []
    try {
      await run({ query: (sql: string, p?: any[]) => { statements.push(sql); return query(sql, p) } })
      assert.match(statements[0], /^SET LOCAL statement_timeout = \d+$/) // a locked table must not hang the collection
    } catch (err) {
      ;[days, marks] = before
      throw err
    }
  })
  return { days: () => [...days.values()], marks: () => [...marks.values()], games, failOn: (part) => { failing = part } }
}

const T = Date.UTC(2026, 11, 1)
const at = (ms: number): Date => new Date(T + ms)
const answer = (...list: Array<[ip: string, servers: number, players: number, playersMax: number]>): Map<string, AddressCount> =>
  new Map(list.map(([ip, servers, players, playersMax]) => [ip, { servers, players, playersMax }]))
const spans = (rows: MarkRow[]): unknown[] => rows.map((m) => [m.ip, +m.started_at - T, +m.until - T, m.reason])

test('nothing touches the tables until the migrations have run', async (t) => {
  const transaction = t.mock.method(AppDataSource, 'transaction', async () => {})
  await closeFarmDays(at(0))
  await recordFarms(730, limitsOf(730), answer(['192.0.2.1', 1, 66, 66]), at(0))
  assert.equal(transaction.mock.callCount(), 0)
  enableStorage() // for the tests below
})

test('collections in a row leave the marks of the reference', async (t) => {
  const db = fakeTables(t)
  const input = csv('farms_input_addresses.csv')
  const expected = new Map(csv('farms_expected_marks.csv').map(([appid, ip, slot, , farm, until]) => [`${appid} ${ip} ${slot}`, { farm, until }]))
  for (const slot of [...new Set(input.map((r) => r[2]))].sort()) {
    const now = Date.parse(slot)
    await closeFarmDays(new Date(slot))
    for (const appid of [240, 730]) {
      const rows = input.filter((r) => r[0] === String(appid) && r[2] === slot)
      if (rows.length === 0) continue
      await recordFarms(appid, limitsOf(appid), answer(...rows.map((r) => [r[1], Number(r[3]), Number(r[4]), Number(r[5])] as [string, number, number, number])), new Date(slot))
      let [servers, players] = [0, 0]
      for (const [, ip, , k, s] of rows) {
        const want = expected.get(`${appid} ${ip} ${slot}`)!
        const own = db.marks().filter((m) => m.appid === appid && m.ip === ip)
        const last = own.sort((a, b) => +a.started_at - +b.started_at).at(-1)
        assert.equal(own.filter((m) => +m.started_at <= now && now < +m.until).length, Number(want.farm), `${appid} ${ip} ${slot}`)
        assert.equal(last ? +last.until : NaN, Date.parse(want.until), `${appid} ${ip} ${slot}`)
        if (want.farm === '1') [servers, players] = [servers + Number(k), players + Number(s)]
      }
      assert.deepEqual(db.games.get(appid), [servers, players], `${appid} ${slot}`)
    }
  }
})

// 48 collections of 20 servers with 12 players each
const farmDay = async (day: number, ip = '192.0.2.1'): Promise<void> => {
  for (let i = 0; i < FARM.daySlots; i++) await recordFarms(730, limitsOf(730), answer([ip, 20, 240, 24]), at(day * DAY_MS + i * HOUR_MS / 4))
}

test('the days missed while the Worker was down are closed from their own midnights, once', async (t) => {
  const db = fakeTables(t)
  await farmDay(0)
  await farmDay(1)
  await farmDay(12)
  await recordFarms(730, limitsOf(730), answer(['192.0.2.1', 1, 5, 5]), at(20 * DAY_MS))
  assert.deepEqual(db.marks(), [])

  await closeFarmDays(at(20 * DAY_MS + HOUR_MS))
  const want = [['192.0.2.1', DAY_MS, 9 * DAY_MS, 'day_full'], ['192.0.2.1', 13 * DAY_MS, 20 * DAY_MS, 'day_full']]
  assert.deepEqual(spans(db.marks()), want)
  const { slots, servers, players, playersMax } = db.marks()[0]
  assert.deepEqual({ slots, servers, players, playersMax }, { slots: 48, servers: 960, players: 11_520, playersMax: null })
  assert.deepEqual(db.days().map((d) => d.day), [T + 20 * DAY_MS]) // the day that goes on stays

  await closeFarmDays(at(20 * DAY_MS + HOUR_MS))
  assert.deepEqual(spans(db.marks()), want)
})

test('a day whose mark could not be saved stays and is closed by the next collection', async (t) => {
  const db = fakeTables(t)
  await farmDay(0)
  db.failOn('INSERT INTO farm_marks')
  await closeFarmDays(at(DAY_MS))
  assert.equal(db.days().length, 1)
  assert.deepEqual(db.marks(), [])

  db.failOn(null)
  await closeFarmDays(at(DAY_MS + HOUR_MS / 4))
  assert.deepEqual(db.days(), [])
  assert.deepEqual(spans(db.marks()), [['192.0.2.1', DAY_MS, 8 * DAY_MS, 'day_full']])
})

test('a mark keeps the numbers of the latest trigger, and a failed collection changes nothing but clears the totals', async (t) => {
  const db = fakeTables(t)
  const other: [string, number, number, number] = ['192.0.2.9', 2, 30, 20]
  await recordFarms(730, limitsOf(730), answer(['192.0.2.1', 100, 500, 24], other), at(0))
  await recordFarms(730, limitsOf(730), answer(['192.0.2.1', 110, 600, 30], other), at(HOUR_MS))
  await recordFarms(730, limitsOf(730), answer(['192.0.2.1', 3, 10, 5], other), at(2 * HOUR_MS)) // marked, but nothing fires
  const marks = db.marks()
  assert.deepEqual(marks, [{
    appid: 730, ip: '192.0.2.1', started_at: at(0), until: at(HOUR_MS + FARM.keepMs), reason: 'many', slots: 1, servers: 110, players: 600, playersMax: 30,
  }])
  assert.deepEqual(db.games.get(730), [3, 10])

  const days = db.days()
  db.failOn('FROM farm_marks')
  await recordFarms(730, limitsOf(730), answer(['192.0.2.1', 120, 700, 30], other), at(3 * HOUR_MS))
  assert.deepEqual([db.marks(), db.days()], [marks, days])
  assert.deepEqual(db.games.get(730), [null, null])

  await recordFarms(730, limitsOf(730), answer(), at(4 * HOUR_MS)) // an empty answer is no collection
  assert.deepEqual(db.days(), days)
})

// The whole job with Steam and the database replaced: 60 servers of CS:Source on one address, dropped before saving
async function collect(t: TestContext, over: { collected?: boolean; transaction?: () => Promise<void> } = {}): Promise<{ log: string[]; farms: any[][] }> {
  const log: string[] = []
  const farms: any[][] = []
  process.env.STEAM_API_KEY = 'test'
  t.mock.method(globalThis, 'setTimeout', (f: () => void) => { setImmediate(f) })
  t.mock.method(axios, 'get', async (url: string) => {
    const appid = Number(/\\appid\\(\d+)/.exec(new URL(url).searchParams.get('filter')!)![1])
    log.push(`steam ${appid}`)
    const server = (ip: string, port: number): object => ({ addr: `${ip}:${port}`, appid, name: 'server', players: 2, max_players: 10, region: 3, map: 'm' })
    const farm = Array.from({ length: 60 }, (_, i) => server('192.0.2.1', 27015 + i))
    return { data: { response: { servers: appid === 240 ? [...farm, farm[0], server('192.0.2.2', 27015)] : [server('192.0.2.3', 27015)] } } }
  })
  t.mock.method(AppDataSource, 'getRepository', () => ({ upsert: async () => {}, insert: async () => {} }))
  t.mock.method(AppDataSource, 'query', async (sql: string, p: any[] = []) => {
    if (sql.startsWith('SELECT 1 FROM online_raw')) return over.collected ? [{}] : []
    if (sql.startsWith('UPDATE games')) log.push(`saved ${p[3]}: ${p[1]} server(s)`)
    if (sql.startsWith('UPDATE servers')) return [[], 0]
    return []
  })
  t.mock.method(AppDataSource, 'transaction', async (run: (db: unknown) => Promise<void>) => {
    if (over.transaction) return over.transaction()
    await run({
      query: async (sql: string, p: any[]) => {
        if (sql.startsWith('DELETE FROM farm_days')) { log.push('close days'); return [[], 0] }
        if (sql.startsWith('INSERT INTO farm_days')) { log.push(`farms ${p[0]}`); farms.push(p) }
        return []
      },
    })
  })
  await runCollectJob()
  return { log, farms }
}

test('days are closed before the first game; farms are counted from the whole answer, only in games that have them', async (t) => {
  const { log, farms } = await collect(t)
  assert.deepEqual(log.slice(0, 2), ['close days', `steam ${TRACKED_GAMES[0].appid}`])
  assert.deepEqual(log.filter((l) => l.startsWith('farms')), ['farms 240', 'farms 730'])
  assert.deepEqual(log.filter((l) => l.includes(' 240')), ['steam 240', 'saved 240: 1 server(s)', 'farms 240'])
  assert.deepEqual(farms[0].slice(2), [['192.0.2.1', '192.0.2.2'], [60, 1], [120, 2]])
})

test('a slot that is already collected is not added to the days again', async (t) => {
  assert.deepEqual((await collect(t, { collected: true })).log, [])
})

test('failing farm tables do not stop the collection', async (t) => {
  const { log } = await collect(t, { transaction: async () => { throw new Error('no table') } })
  assert.equal(log.filter((l) => l.startsWith('saved')).length, TRACKED_GAMES.length)
})
