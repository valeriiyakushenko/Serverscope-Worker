import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { DailyServer, fastGrowing, GROWTH, nameKey } from './fastGrowing'

// Reference calculation in Python: real servers of 18.12.2026 with replaced names and addresses, among them
// every server that only one of the rules removes
const REF = join(__dirname, '../../test-reference')

function csv(name: string): string[][] {
  return readFileSync(join(REF, name), 'utf8').trim().split('\n').slice(1).map((line) => line.split(','))
}

test('matches the reference lists', () => {
  const input = csv('fast_growing_input_servers.csv')
  const expected = csv('fast_growing_expected.csv')
  let listed = 0
  for (const [appid, collected] of csv('fast_growing_input_days.csv')) {
    const servers = input.filter((r) => r[1] === appid)
      .map(([id, , ip, name, sums]) => ({ serverId: Number(id), ip, name, sums: sums.split(' ').map(Number) }))
    const want = expected.filter((r) => r[0] === appid)
    const got = fastGrowing(Number(appid), collected.split(' ').map(Number), servers, new Set())
    assert.deepEqual(got.map((s) => s.serverId), want.map((r) => Number(r[1])), `servers of ${appid}`)
    got.forEach((s, i) => [s.level, s.base, s.growth].forEach((value, k) => {
      assert.ok(Math.abs(value - Number(want[i][k + 2])) <= 1e-9, `server ${s.serverId}: ${value} vs ${want[i][k + 2]}`)
    }))
    listed += got.length
  }
  assert.equal(listed, expected.length)
})

const DAYZ = 221100
const RUST = 252490
const full = new Array<number>(GROWTH.windowDays).fill(96)
// online of the last days, oldest first; 0 before
const server = (serverId: number, ...last: number[]): DailyServer => ({
  serverId, ip: `ip${serverId}`, name: '', sums: [...new Array<number>(GROWTH.windowDays - last.length).fill(0), ...last.map((a) => a * 96)],
})
const ids = (appid: number, collected: number[], servers: DailyServer[], hard: number[] = []): number[] =>
  fastGrowing(appid, collected, servers, new Set(hard)).map((s) => s.serverId)

test('a server with an active hard flag is not listed', () => {
  assert.deepEqual(ids(DAYZ, full, [server(1, 40, 40, 40), server(2, 30, 30, 30)], [1]), [2])
})

test('a day without collections is no data, not 0 players', () => {
  const outage = [...full.slice(0, -1), 10] // yesterday
  assert.deepEqual(ids(DAYZ, outage, [server(1, 30, 30, 0)]), [1])
  assert.deepEqual(ids(DAYZ, full, [server(1, 30, 30, 0)]), [])
  assert.deepEqual(ids(DAYZ, [...full.slice(0, -2), 10, 10], [server(1, 30, 30, 30)]), []) // one day is not enough
})

test('only Rust needs 5 days without a collapse', () => {
  const wipe = server(1, 86, 10, 35, 61, 40)
  assert.deepEqual(ids(RUST, full, [wipe]), [])
  assert.deepEqual(ids(DAYZ, full, [wipe]), [1])
})

test('names are compared by letters', () => {
  assert.equal(nameKey('Easy-Rust Friendly | FULLWIPE 16.12 16/12'), nameKey('Easy-Rust Friendly | FULLWIPE 11.12 11/12'))
  assert.equal(nameKey('【好国服】/1216/2倍'), nameKey('【好国服】/1212/2倍'))
  assert.notEqual(nameKey('РУССКИЙ СЕРВЕР'), nameKey('ДРУГОЙ СЕРВЕР'))
})
