import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseNetworks } from '../config/copyNetworks'
import { countedOnce, rankedOnce } from './copies'
import { placeTotals } from './placeTotals'

const csv = (name: string): string[][] => readFileSync(join(__dirname, '../../test-reference', name), 'utf8')
  .trim().split('\n').slice(1).map((line) => line.split(','))
const NETWORKS = csv('copies_networks.csv').map(([part]) => part)

const input = csv('copies_input_servers.csv').map(([slot, addr, name, map, region, players, farm]) => ({
  slot, addr, name, map, region: Number(region), players: Number(players), farm: farm === '1',
  appid: 730, ip: addr.split(':')[0], queryPort: Number(addr.split(':')[1]),
}))
const slots = [...new Set(input.map((s) => s.slot))]
const countedAt = (slot: string): Set<typeof input[number]> => new Set(countedOnce(input.filter((s) => s.slot === slot && !s.farm), NETWORKS))

test('the counted servers of every collection match the reference', () => {
  const got = slots.flatMap((slot) => {
    const counted = countedAt(slot)
    return input.filter((s) => s.slot === slot).map((s) => [slot, s.addr, counted.has(s) ? '1' : '0'].join())
  })
  assert.deepEqual(got.sort(), csv('copies_expected_servers.csv').map((r) => r.join()).sort())
})

test('totals of the game, its regions and maps match the reference; a place without counted servers is 0', () => {
  const got = slots.flatMap((slot) => {
    const counted = countedAt(slot)
    const rows = input.filter((s) => s.slot === slot).map((s) => ({ ...s, counted: counted.has(s) }))
    const sum = [...counted].reduce((n, s) => n + s.players, 0)
    return [
      [slot, 'game', '', sum, counted.size].join(),
      ...(['region', 'map'] as const).flatMap((kind) => placeTotals(rows, kind).filter((p) => p.servers > 0).map((p) => [slot, kind, p.place, p.players, p.servers].join())),
    ]
  })
  assert.deepEqual(got.sort(), csv('copies_expected_totals.csv').map((r) => r.join()).sort())
  const empty = placeTotals([{ appid: 730, map: 'a', region: 3, players: 9, counted: false }], 'region')
  assert.deepEqual(empty, [{ appid: 730, place: 3, players: 0, servers: 0 }]) // the region was collected
})

test('hours match the reference: a collection with farms only is 0 players, a missing one is not a collection', () => {
  const hours = new Map<string, number[][]>()
  for (const slot of slots) {
    const counted = [...countedAt(slot)]
    const hour = `${slot.slice(0, 13)}:00:00Z`
    hours.set(hour, [...hours.get(hour) ?? [], [counted.reduce((n, s) => n + s.players, 0), counted.length]])
  }
  const sum = (rows: number[][], i: number): number => rows.reduce((n, r) => n + r[i], 0)
  const got = [...hours].map(([hour, rows]) => [hour, sum(rows, 0), sum(rows, 1), Math.max(...rows.map((r) => r[0])), rows.length].join())
  assert.deepEqual(got, csv('copies_expected_hours.csv').map((r) => r.join()))
})

test('the ranked servers match the reference', () => {
  const servers = csv('copies_input_ranked.csv').map(([id, name, farm]) => ({ serverId: Number(id), name, farm }))
  const ranked = new Set(rankedOnce(servers.filter((s) => s.farm === '0'), NETWORKS))
  assert.deepEqual(servers.map((s) => [s.serverId, ranked.has(s) ? 1 : 0].join()), csv('copies_expected_ranked.csv').map((r) => r.slice(0, 2).join()))
})

test('a network with a character outside ASCII is found by exactly this character', () => {
  const networks = parseNetworks('ALPHA.EXAMPLE;BETA \u2022')
  const twice = (name: string): number => countedOnce([1, 2].map((queryPort) => ({ name, players: 5, ip: '192.0.2.1', queryPort })), networks).length
  assert.equal(twice('* BETA \u2022 SURF *'), 1)
  assert.equal(twice('* BETA \u00b7 SURF *'), 2) // a dot that looks like it
})

test('without networks every server counts, and the list is read from one line', () => {
  assert.equal(countedOnce(input, []).length, input.length)
  assert.deepEqual(parseNetworks(' ALPHA.EXAMPLE ; BETA •;; '), NETWORKS)
  assert.deepEqual(parseNetworks(undefined), [])
})
