import { TestContext, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import axios from 'axios'

import { STEAM_API_LIMIT, SteamServer } from '../api/steamClient'
import { GameConfig, TRACKED_GAMES } from '../config/games'
import { countAddresses, slotReason } from '../services/farms'
import { logger } from '../logger'
import { fetchGameServers, splitNode } from './collectServers'

type Node = Parameters<typeof splitNode>[0]

let nextId = 0
const server = (over: Partial<SteamServer> = {}): SteamServer => {
  nextId++
  return { addr: `10.0.${nextId >> 8}.${nextId & 255}:27015`, name: `server ${nextId}`, region: 3, map: 'de_dust2', gametype: '', ...over } as SteamServer
}
const servers = (n: number, over: (i: number) => Partial<SteamServer>): SteamServer[] => Array.from({ length: n }, (_, i) => server(over(i)))

// One condition of a Steam filter, e.g. \map\de_dust2
function matchesCondition(s: SteamServer, key: string, value: string): boolean {
  if (key === 'region') return String(s.region) === value
  if (key === 'map') return s.map === value
  if (key === 'gametype') return s.gametype.split(',').includes(value)
  if (key === 'gameaddr') return s.addr.startsWith(`${value}:`)
  return true // appid, empty: the same for every server here
}
const matches = (node: Node, s: SteamServer): boolean => {
  const holds = (condition: string): boolean => {
    const [, key, value] = condition.split('\\')
    return matchesCondition(s, key, value)
  }
  return node.pos.every(holds) && !node.neg.some(holds)
}
const assertCoveredOnce = (children: Node[], all: SteamServer[]): void => {
  for (const s of all) assert.equal(children.filter((c) => matches(c, s)).length, 1, `region ${s.region}, map ${s.map}, tags ${s.gametype}`)
}

const root: Node = { pos: [], neg: [], byRegion: false, byMap: false }

test('the first split is 9 regions, every server is in exactly one', () => {
  const all = [0, 1, 2, 3, 4, 5, 6, 7, -1, 255].map((region) => server({ region }))
  const children = splitNode(root, all)
  assert.equal(children?.length, 9)
  assertCoveredOnce(children!, all)
})

test('a region over the limit is split by its most common map, then by the tag closest to half', () => {
  const region: Node = { ...root, pos: ['\\region\\3'], byRegion: true }
  const all = servers(100, (i) => ({
    map: i < 80 ? 'de_dust2' : `map${i % 4}`,
    gametype: `secure,${i % 10 < 4 ? 'retake' : i % 10 < 7 ? 'public' : 'awp'}`, // 100 %, 40 %, 30 % and 30 %
  }))
  const byMap = splitNode(region, all)!
  assert.deepEqual(byMap.map((n) => [n.pos, n.neg]), [[['\\region\\3', '\\map\\de_dust2'], []], [['\\region\\3'], ['\\map\\de_dust2']]])
  assertCoveredOnce(byMap, all)

  // the rest of the region is split by its next map
  assert.deepEqual(splitNode(byMap[1], all.filter((s) => matches(byMap[1], s)))![0].pos, ['\\region\\3', '\\map\\map0'])

  const oneMap = all.filter((s) => matches(byMap[0], s))
  const byTag = splitNode(byMap[0], oneMap)!
  assert.deepEqual(byTag[0].pos.slice(2).concat(byTag[1].neg), ['\\gametype\\retake', '\\gametype\\retake'])
  assertCoveredOnce(byTag, oneMap)
})

test('servers without a map do not break the split', () => {
  const region: Node = { ...root, pos: ['\\region\\3'], byRegion: true }
  const all = servers(100, (i) => ({ map: i < 80 ? undefined : 'de_dust2' }))
  const byMap = splitNode(region, all)!
  assert.deepEqual(byMap[0].pos, ['\\region\\3', '\\map\\de_dust2'])
  assertCoveredOnce(byMap, all)
  // none of the rest has a map: nothing is left to split by
  assert.equal(splitNode(byMap[1], all.filter((s) => matches(byMap[1], s))), null)
})

test('a tag that changes from minute to minute is not used for a split', () => {
  const node: Node = { ...root, byRegion: true, byMap: true }
  const half = (i: number): string => (i % 2 === 0 ? '09:19' : '21:40')
  assert.deepEqual(splitNode(node, servers(20, (i) => ({ gametype: `${half(i)},${i < 3 ? 'pvp' : 'pve'}` })))![0].pos, ['\\gametype\\pve'])
  assert.equal(splitNode(node, servers(20, (i) => ({ gametype: half(i) }))), null)
})

// Steam itself: applies the filter to the list and cuts the answer. The filter is \key\value pairs, \nor\N negates the next N
function fakeSteam(all: SteamServer[]): (url: string) => Promise<unknown> {
  return async (url) => {
    const parts = new URL(url).searchParams.get('filter')!.split('\\').slice(1)
    let negated = 0
    let found = all
    for (let i = 0; i < parts.length; i += 2) {
      const [key, value] = [parts[i], parts[i + 1]]
      if (key === 'nor') {
        negated = Number(value)
        continue
      }
      const want = negated === 0
      if (negated > 0) negated--
      if (key !== 'appid' && key !== 'empty') found = found.filter((s) => matchesCondition(s, key, value) === want)
    }
    return { data: { response: { servers: found.slice(0, STEAM_API_LIMIT) } } }
  }
}

test('an answer of 9500 servers and more is split until the list is complete', async (t) => {
  process.env.STEAM_API_KEY = 'test'
  t.mock.method(globalThis, 'setTimeout', (f: () => void) => { setImmediate(f) }) // the pause between requests
  const game = { appid: 240, name: 'test', splitOnLimit: true }
  const ask = async (all: SteamServer[], over = {}): Promise<{ requests: number; found: number; complete: boolean }> => {
    const get = mock.method(axios, 'get', fakeSteam(all))
    const { servers: got, complete } = await fetchGameServers({ ...game, ...over })
    get.mock.restore()
    return { requests: get.mock.callCount(), found: new Set(got.map((s) => s.addr)).size, complete }
  }

  const region = (i: number): Partial<SteamServer> => ({ region: [0, 1, 2, 3, 4, 5, 6, 7, 255][i % 9] })
  assert.deepEqual(await ask(servers(9_499, region)), { requests: 1, found: 9_499, complete: true })
  assert.deepEqual(await ask(servers(9_500, region)), { requests: 10, found: 9_500, complete: true })
  // 12 000 servers of one region and one map: 9 regions, 2 parts by map, 2 by tag
  const oneMap = servers(12_000, (i) => ({ gametype: i % 2 === 0 ? 'retake' : 'public' }))
  assert.deepEqual(await ask(oneMap), { requests: 14, found: 12_000, complete: true })
  // without the split the answer stays cut and is reported as incomplete
  assert.deepEqual(await ask(oneMap, { splitOnLimit: false }), { requests: 1, found: 10_000, complete: false })
})

// The filters of every request for the list, without the parts that never change
async function askFor(t: TestContext, all: SteamServer[], over: Partial<GameConfig>, marked?: string[]): Promise<{ filters: string[]; found: SteamServer[]; complete: boolean }> {
  process.env.STEAM_API_KEY = 'test'
  t.mock.method(globalThis, 'setTimeout', (f: () => void) => { setImmediate(f) })
  const get = mock.method(axios, 'get', fakeSteam(all))
  const { servers: found, complete } = await fetchGameServers({ appid: 240, name: 'test', splitOnLimit: true, ...over }, marked)
  get.mock.restore()
  const filters = get.mock.calls.map((c) => new URL(String(c.arguments[0])).searchParams.get('filter')!)
  assert.ok(filters.every((f) => f.startsWith('\\appid\\240') && f.endsWith('\\empty\\1')))
  return { filters: filters.map((f) => f.slice('\\appid\\240'.length, -'\\empty\\1'.length)), found, complete }
}
const EXCLUDE = { excludeFarms: true, dropFarms: true, farmLimits: { maxPlayers: 65, manyServers: 100 } }
const farm = (ip: string, n: number, over: Partial<SteamServer> = {}): SteamServer[] => servers(n, (i) => ({ addr: `${ip}:${20000 + i}`, players: 1, ...over }))
const live = (n: number, over: Partial<SteamServer> = {}): SteamServer[] => servers(n, (i) => ({ players: 5, region: i % 8, ...over }))
const onFarms = (list: SteamServer[]): number => list.filter((s) => s.addr.startsWith('192.0.2.')).length

test('Counter-Strike 1.6 asks for one version without the marked addresses, and the log keeps only the start of a long filter', async (t) => {
  process.env.STEAM_API_KEY = 'test'
  const get = t.mock.method(axios, 'get', async () => ({ data: { response: { servers: live(3) } } }))
  const info = t.mock.method(logger, 'info', () => {})
  const game = TRACKED_GAMES.find((g) => g.appid === 10)!
  const marked = Array.from({ length: 66 }, (_, i) => `192.0.2.${i}`)
  assert.equal((await fetchGameServers(game, marked)).complete, true)

  const filter = new URL(String((get.mock.calls[0].arguments as unknown[])[0])).searchParams.get('filter')!
  assert.equal(get.mock.callCount(), 1)
  assert.equal(filter, `\\appid\\10\\version_match\\1.1.2.7/Stdio\\nor\\66${marked.map((ip) => `\\gameaddr\\${ip}`).join('')}\\empty\\1`)
  const line = String(info.mock.calls[0].arguments[0])
  assert.ok(line.includes(filter.slice(0, 300)) && line.includes(`${filter.length} characters`) && line.length < 400, line)

  await fetchGameServers({ appid: 240, name: 'test' })
  assert.ok(info.mock.calls.some((c) => String(c.arguments[0]).includes('(filter: \\appid\\240\\empty\\1)'))) // a short one as it is
})

test('without excludeFarms the requests do not know about the marks', async (t) => {
  const all = [...farm('192.0.2.1', 9_000), ...live(1_000)]
  const { filters, complete } = await askFor(t, all, { ...EXCLUDE, excludeFarms: undefined, baseFilter: '\\dedicated\\1' }, ['192.0.2.1'])
  assert.deepEqual(filters, [
    '', '\\region\\0', '\\region\\1', '\\region\\2', '\\region\\3', '\\region\\4', '\\region\\5', '\\region\\6', '\\region\\7',
    '\\nor\\8\\region\\0\\region\\1\\region\\2\\region\\3\\region\\4\\region\\5\\region\\6\\region\\7',
  ].map((f) => `\\dedicated\\1${f}`))
  assert.equal(complete, true)
})

test('marked addresses are left out of the request', async (t) => {
  const all = [...farm('192.0.2.1', 20_000), ...farm('192.0.2.11', 50), ...live(1_000)]
  const { filters, found, complete } = await askFor(t, all, EXCLUDE, ['192.0.2.1'])
  assert.deepEqual(filters, ['\\nor\\1\\gameaddr\\192.0.2.1'])
  assert.deepEqual([found.length, onFarms(found), complete], [1_050, 50, true]) // 192.0.2.11 is another address
})

test('without marks the farms are found in the cut answers and left out one after another', async (t) => {
  const all = [...farm('192.0.2.1', 9_900), ...farm('192.0.2.2', 9_950), ...farm('192.0.2.3', 60), ...live(1_000)]
  const { filters, found, complete } = await askFor(t, all, EXCLUDE)
  assert.deepEqual(filters, ['', '\\nor\\2\\gameaddr\\192.0.2.1\\gameaddr\\192.0.2.2'])
  assert.equal(complete, true)
  assert.equal(found.length - onFarms(found), 1_000)
  // every address left out has its reason in the result, so it gets its mark; the third one is too small for a farm
  const counts = countAddresses(found)
  assert.deepEqual(['192.0.2.1', '192.0.2.2', '192.0.2.3'].map((ip) => slotReason(counts.get(ip)!, EXCLUDE.farmLimits)), ['many', 'many', null])
})

test('no more than 280 addresses are left out, in one group with the conditions of the split', async (t) => {
  const marked = Array.from({ length: 300 }, (_, i) => `198.51.${i >> 8}.${i & 255}`)
  // the farm is found in the first answer, but there is no room for it: the list is split
  const { filters, complete } = await askFor(t, [...farm('192.0.2.1', 9_000, { region: 1 }), ...live(1_600)], EXCLUDE, marked)
  const addresses = marked.slice(0, 280).map((ip) => `\\gameaddr\\${ip}`).join('')
  assert.equal(filters.length, 10)
  assert.equal(filters[0], `\\nor\\280${addresses}`)
  assert.equal(filters[1], `\\region\\0\\nor\\280${addresses}`)
  assert.equal(filters[9], `\\nor\\288${[0, 1, 2, 3, 4, 5, 6, 7].map((r) => `\\region\\${r}`).join('')}${addresses}`)
  assert.equal(complete, true)
})

test('addresses that do not fit into the URL are not left out, and a farm without room does not repeat the request', async (t) => {
  const marked = Array.from({ length: 280 }, (_, i) => `198.${100 + (i >> 7)}.${100 + (i & 127)}.100`) // the longest form
  const { filters, complete } = await askFor(t, [...farm('192.0.2.1', 9_000, { region: 1 }), ...live(1_600)], EXCLUDE, marked.slice(0, 275))
  assert.equal(filters.length, 10)
  const counts = filters.map((f) => f.split('\\gameaddr\\').length - 1)
  assert.ok(counts.every((n) => n > 240 && n < 275), counts.join())
  assert.ok(counts[9] < counts[0]) // the conditions of the split go first
  filters.forEach((f, i) => {
    const total = encodeURIComponent(`\\appid\\240${f}\\empty\\1`).length
    assert.ok(total > 7_800 && total < 7_990, String(total))
    assert.equal(Number(/\\nor\\(\d+)/.exec(f)![1]), counts[i] + (i === 9 ? 8 : 0))
    assert.ok(f.includes(marked[0]))
  })
  assert.equal(complete, true)
})

test('a farm found in one part is left out of that part and of all the later ones', async (t) => {
  // the first answer holds 60 servers of the farm, too few; region 3 shows the rest of it
  const big = live(9_940, { region: 3 })
  const all = [...farm('192.0.2.1', 60, { region: 0 }), ...big, ...farm('192.0.2.1', 200, { region: 3 }).map((s, i) => ({ ...s, addr: `192.0.2.1:${30000 + i}` }))]
  const { filters, found, complete } = await askFor(t, all, EXCLUDE)
  const without = '\\gameaddr\\192.0.2.1'
  assert.deepEqual(filters.slice(4, 6), ['\\region\\3', `\\region\\3\\nor\\1${without}`])
  assert.ok(filters.slice(5).every((f) => f.includes(without)))
  assert.equal(found.length - onFarms(found), 9_940)
  assert.equal(complete, false) // one map without tags: nothing is left to split by
})

test('looking for farms stays within the 100 requests', async (t) => {
  process.env.STEAM_API_KEY = 'test'
  t.mock.method(globalThis, 'setTimeout', (f: () => void) => { setImmediate(f) })
  // every answer is at the limit and shows one more farm: the same 100 servers listed many times
  let n = 0
  const get = t.mock.method(axios, 'get', async () => {
    const one = farm(`192.0.2.${n++}`, 100)
    return { data: { response: { servers: Array.from({ length: 9_500 }, (_, i) => one[i % 100]) } } }
  })
  const { complete } = await fetchGameServers({ appid: 240, name: 'test', splitOnLimit: true, ...EXCLUDE })
  assert.deepEqual([get.mock.callCount(), complete], [100, false])
})

test('the full list of Counter-Strike 2 is asked for in parts, farms included', async (t) => {
  process.env.STEAM_API_KEY = 'test'
  t.mock.method(globalThis, 'setTimeout', (f: () => void) => { setImmediate(f) })
  // one address holds enough servers to be a farm: its servers must come too, the site shows how many were not counted
  const farm = servers(200, (i) => ({ addr: `192.0.2.1:${27_000 + i}` }))
  const all = [...farm, ...servers(11_800, (i) => ({ map: i % 2 === 0 ? 'de_dust2' : 'de_mirage' }))]
  const get = t.mock.method(axios, 'get', fakeSteam(all))
  const { servers: found, complete } = await fetchGameServers(TRACKED_GAMES.find((g) => g.appid === 730)!, ['192.0.2.1'])

  const base = '\\appid\\730\\nor\\1\\gametype\\hidden'
  const filters = get.mock.calls.map((c) => new URL(String(c.arguments[0])).searchParams.get('filter')!)
  assert.deepEqual(filters, [
    '', '\\region\\0', '\\region\\1', '\\region\\2', '\\region\\3', '\\region\\3\\map\\de_dust2', '\\region\\3\\nor\\1\\map\\de_dust2',
    '\\region\\4', '\\region\\5', '\\region\\6', '\\region\\7',
    `\\nor\\8${[0, 1, 2, 3, 4, 5, 6, 7].map((r) => `\\region\\${r}`).join('')}`,
  ].map((part) => `${base}${part}\\empty\\1`))
  assert.equal(complete, true)
  assert.equal(found.length, all.length)
})
