import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import axios from 'axios'

import { STEAM_API_LIMIT, SteamServer } from '../api/steamClient'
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
