import 'reflect-metadata'
import { TestContext, test } from 'node:test'
import assert from 'node:assert/strict'
import axios from 'axios'

import { COPY_NETWORKS } from '../config/copyNetworks'
import { AppDataSource } from '../config/database'
import { TRACKED_GAMES } from '../config/games'
import { logger } from '../logger'
import { closeFarmDays } from '../services/farmService'
import { HOUR_MS } from '../services/storagePartitions'
import { enableStorage } from '../services/storageService'
import { runCollectJob } from './collectServers'

const at = (ms: number): Date => new Date(Date.UTC(2026, 11, 1) + ms)
enableStorage()

// Steps of the farms use their own connection, everything else a transaction of the data source
function mockTransactions(t: TestContext, query: (sql: string, p: any[]) => Promise<unknown>): void {
  const transaction = async (run: (db: unknown) => Promise<void>): Promise<void> => run({ query })
  t.mock.method(AppDataSource, 'transaction', transaction)
  t.mock.method(AppDataSource, 'createQueryRunner', () => ({ connect: async () => undefined, manager: { transaction }, release: async () => {} }))
}

// The whole job with Steam and the database replaced
interface Collected { log: string[]; farms: any[][]; saved: string[]; games: Map<number, number[]>; regions: any[][]; maps: any[][]; starts: Date[] }
async function collect(t: TestContext, over: { collected?: boolean; failing?: boolean; lost?: number; slot?: number; players?: unknown[]; cs16?: string[] } = {}): Promise<Collected> {
  const got: Collected = { log: [], farms: [], saved: [], games: new Map(), regions: [], maps: [], starts: [] }
  process.env.STEAM_API_KEY = 'test'
  t.mock.timers.enable({ apis: ['Date'], now: at(over.slot ?? 0) })
  t.mock.method(globalThis, 'setTimeout', (f: () => void) => { setImmediate(f) })
  t.mock.method(axios, 'get', async (url: string) => {
    const appid = Number(/\\appid\\(\d+)/.exec(new URL(url).searchParams.get('filter')!)![1])
    got.log.push(`steam ${appid}`)
    const left = new URL(url).searchParams.get('filter')!.split('\\gameaddr\\').slice(1).map((p) => p.split('\\')[0])
    if (left.length > 0) got.log.push(`without ${left.join()}`)
    const server = (ip: string, port: number, players = 2, name = 'server', region = 3): object => ({ addr: `${ip}:${port}`, appid, name, players, max_players: 10, region, map: `map ${region}` })
    // 60 servers on one address (one of them twice); in the other farm game also copies of one server
    const farm = Array.from({ length: 60 }, (_, i) => server('192.0.2.1', 27015 + i, 2, `farm ${i}`, 7))
    const copies = [5, 9, 6].map((players, i) => server(`192.0.2.${10 + i}`, 27015, players, 'ALPHA.EXAMPLE | 1', i))
    const servers = appid === 240 ? [...farm, farm[0], server('192.0.2.2', 27015)]
      : appid === 730 ? [server('192.0.2.3', 27015, 66), server('192.0.2.4', 27015), ...copies] : [server('192.0.2.3', 27015)]
    if (appid === 10 && over.cs16) servers.splice(0, 1, ...over.cs16.map((ip) => server(ip, 27015, 2, 'server', ip.startsWith('169.254.') ? 5 : 3)))
    // servers whose number of players is not a number, one of them in a copy network
    servers.push(...(over.players ?? []).map((players, i) => ({ ...server(`192.0.2.${20 + i}`, 27015, 0, i === 0 ? 'ALPHA.EXAMPLE | 1' : 'server'), players })))
    return { data: { response: { servers: (servers as Array<{ addr: string }>).filter((s) => !left.includes(s.addr.split(':')[0])) } } }
  })
  t.mock.method(AppDataSource, 'getRepository', () => ({
    upsert: async (rows: any[]) => { got.saved.push(...rows.map((r) => `${r.appid} ${r.ip}`)) },
  }))
  t.mock.method(AppDataSource, 'query', async (sql: string, p: any[] = []) => {
    if (sql.startsWith('SELECT 1 FROM online_raw')) return over.collected ? [{}] : []
    if (sql.startsWith('UPDATE games')) { got.log.push(`saved ${p[3]}`); got.games.set(p[3], [p[0], p[1]]) }
    assert.ok(!sql.includes('online_records'))
    if (sql.includes('INSERT INTO online_raw')) {
      got.log.push(`points ${p[0]}`)
      if (p[0] === over.lost) throw new Error('no connection')
      return [{ count: 1 }]
    }
    if (sql.startsWith('UPDATE servers')) { got.log.push(`offline ${p[0]}`); return [[], 0] }
    return []
  })
  mockTransactions(t, async (sql, p) => {
    if (sql.includes('INTO map_hourly')) got.maps.push(p)
    if (sql.includes('INTO region_hourly')) got.regions.push(p)
    if (sql.includes(`'farms_excluded'`)) got.starts.push(p[0])
    if (sql.startsWith('INSERT INTO storage_state AS s')) return [{}]
    if (over.failing && /farm_/.test(sql)) throw new Error('no table')
    if (sql.startsWith('DELETE FROM farm_days')) { got.log.push('close days'); return [[], 0] }
    if (sql.startsWith('INSERT INTO farm_days')) { got.log.push(`farms ${p[0]}`); got.farms.push(p) }
    return []
  })
  await runCollectJob()
  return got
}
const farmsOf = (got: Collected, appid: number): any[] => got.farms.find((p) => p[0] === appid)!
const place = (rows: any[][], appid: number): unknown => rows.filter((p) => p[1].includes(appid)).map((p) => p.slice(2))

test('failing farm tables: every point is saved except those of farms that are not stored, and no totals are made', async (t) => {
  COPY_NETWORKS.push('ALPHA.EXAMPLE')
  const { games, saved, regions, starts } = await collect(t, { failing: true, slot: HOUR_MS / 4 })
  assert.deepEqual(starts, [at(HOUR_MS)]) // the first whole hour without farms, saved once
  assert.deepEqual([...games.keys()].sort(), TRACKED_GAMES.filter((g) => !g.farmLimits).map((g) => g.appid).sort())
  assert.deepEqual(saved.filter((s) => s.startsWith('240')), ['240 192.0.2.2'])
  assert.equal(saved.filter((s) => s.startsWith('730')).length, 5)
  assert.deepEqual(regions.filter((p) => p[1].includes(240) || p[1].includes(730)), [])

  // the tables answer again: the collections that waited are saved before the next one
  const waited: number[] = []
  mockTransactions(t, async (sql, p) => {
    if (sql.startsWith('INSERT INTO farm_days')) waited.push(p[0])
    return sql.startsWith('DELETE') ? [[], 0] : sql.startsWith('INSERT INTO storage_state AS s') ? [{}] : []
  })
  await closeFarmDays(at(HOUR_MS / 2))
  assert.deepEqual(waited, [10, 240, 730])
})

test('marks come before the totals, and farms and copies do not enter them', async (t) => {
  const got = await collect(t, { slot: HOUR_MS / 2 })
  const { log, games, saved, regions, maps, starts } = got
  assert.deepEqual(log.slice(0, 2), ['close days', `steam ${TRACKED_GAMES[0].appid}`])
  assert.deepEqual(log.filter((l) => l.startsWith('farms')), ['farms 10', 'farms 240', 'farms 730'])
  assert.deepEqual(log.filter((l) => l.includes(' 240')), ['steam 240', 'farms 240', 'points 240', 'offline 240', 'saved 240'])
  assert.deepEqual(farmsOf(got, 240).slice(2), [['192.0.2.1', '192.0.2.2'], [60, 1], [120, 2]]) // the whole answer

  assert.deepEqual(games.get(240), [2, 1])
  assert.deepEqual(saved.filter((s) => s.startsWith('240')), ['240 192.0.2.2'])
  assert.deepEqual(place(regions, 240), [[[7, 3], [0, 2], [0, 1]]]) // the region of the farm was collected: 0 players
  assert.deepEqual(place(maps, 240), [[['map 3'], [2], [1]]])

  assert.deepEqual(games.get(730), [8, 2]) // the ordinary server and the middle copy
  assert.equal(saved.filter((s) => s.startsWith('730')).length, 5) // all of them stay in search
  assert.deepEqual(place(regions, 730), [[[3, 0, 1, 2], [2, 0, 0, 6], [1, 0, 0, 1]]])
  assert.deepEqual(place(maps, 730), [[['map 3', 'map 2'], [2, 6], [1, 1]]])
  assert.deepEqual(starts, [])
})

test('a server without a valid number of players counts as 0 players everywhere', async (t) => {
  const { farms, games, regions, maps } = await collect(t, { slot: HOUR_MS, players: [undefined, null, 'x', -1, 1.5, NaN] })
  assert.equal(farms.length, 3)
  for (const p of farms) assert.deepEqual([p[3].slice(-6), p[4].slice(-6)], [[1, 1, 1, 1, 1, 1], [0, 0, 0, 0, 0, 0]])
  assert.deepEqual(games.get(240), [2, 7])
  assert.deepEqual(games.get(730), [7, 7]) // the middle of the copies with 0, 5, 6 and 9 players has 5
  for (const rows of [...regions, ...maps]) assert.ok(rows[3].every(Number.isInteger), JSON.stringify(rows))
})

test('a game whose points cannot be saved is left out of the totals, and the other games go on', async (t) => {
  const { log, games, regions, maps } = await collect(t, { slot: HOUR_MS, lost: 240 })
  assert.deepEqual(log.filter((l) => l.includes(' 240')), ['steam 240', 'farms 240', 'points 240', 'points 240', 'points 240'])
  assert.deepEqual([place(regions, 240), place(maps, 240)], [[], []])
  assert.deepEqual([...games.keys()].sort(), TRACKED_GAMES.map((g) => g.appid).filter((id) => id !== 240).sort())
})

test('a slot that is already collected is not added to the days again', async (t) => {
  assert.deepEqual((await collect(t, { collected: true })).log, [])
})

test('an empty list of copy networks is reported at every collection, and every server counts', async (t) => {
  const list = COPY_NETWORKS.splice(0)
  const warn = t.mock.method(logger, 'warn', () => {})
  const warnings = (): number => warn.mock.calls.filter((c) => /Counter-Strike 2.*COPY_NETWORKS is empty/.test(String(c.arguments[0]))).length
  const { games } = await collect(t, { slot: 5 * HOUR_MS / 4 })
  assert.deepEqual(games.get(730), [22, 4])
  assert.equal(warnings(), 1)
  t.mock.timers.reset()
  await collect(t, { slot: 6 * HOUR_MS / 4 })
  assert.equal(warnings(), 2)
  COPY_NETWORKS.push(...list)
  t.mock.timers.reset()
  await collect(t, { slot: 7 * HOUR_MS / 4 })
  assert.equal(warnings(), 2)
})

test('a game with excludeFarms does not ask for the addresses marked before', async (t) => {
  const game = TRACKED_GAMES.find((g) => g.appid === 240)!
  game.excludeFarms = true
  t.after(() => { delete game.excludeFarms })
  const got = await collect(t, { slot: 2 * HOUR_MS }) // the farm was marked by the tests above
  const { log, games, saved } = got
  assert.deepEqual(log.filter((l) => l.startsWith('without')), ['without 192.0.2.1'])
  assert.deepEqual(farmsOf(got, 240).slice(2), [['192.0.2.2'], [1], [2]]) // no count of the farm: its mark is not made longer
  assert.deepEqual(games.get(240), [2, 1])
  assert.deepEqual(saved.filter((s) => s.startsWith('240')), ['240 192.0.2.2'])
})

test('servers on 169.254.* are left out only where the game says so, and still count in the size of the answer', async (t) => {
  const real = (n: number): string[] => Array.from({ length: n }, (_, i) => `198.51.100.${i}`)
  const linkLocal = (n: number): string[] => Array.from({ length: n }, (_, i) => `169.254.7.${i}`)
  const one = async (hour: number, cs16: string[]): Promise<Collected> => {
    t.mock.timers.reset()
    return collect(t, { slot: hour * HOUR_MS, cs16 })
  }
  const first = await one(10, [...real(4), ...linkLocal(6)])
  assert.deepEqual(first.saved.filter((s) => s.startsWith('10 ')), real(4).map((ip) => `10 ${ip}`))
  assert.deepEqual(first.games.get(10), [8, 4])
  assert.deepEqual(place(first.maps, 10), [[['map 3'], [8], [4]]])
  assert.deepEqual(place(first.regions, 10), [[[3, 5], [8, 0], [4, 0]]]) // collected, but nobody there counts
  assert.equal(farmsOf(first, 10)[2].length, 10) // the farm rule takes the whole answer

  // 4 of 10 servers: a cut answer, although every server that is saved is still there
  assert.ok(!(await one(10.25, real(4))).log.includes('offline 10'))
  // 1 server to save instead of 4, but the answer is as long as before
  assert.ok((await one(10.5, [...real(1), ...linkLocal(9)])).log.includes('offline 10'))
  // nothing to save: the collection still happened
  const none = await one(10.75, linkLocal(10))
  assert.deepEqual([none.games.get(10), place(none.regions, 10)], [[0, 0], [[[5], [0], [0]]]])

  const game = TRACKED_GAMES.find((g) => g.appid === 10)!
  game.skipLinkLocal = false
  t.after(() => { game.skipLinkLocal = true })
  assert.deepEqual((await one(12, linkLocal(2))).games.get(10), [4, 2])
})
