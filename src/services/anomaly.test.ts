import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { dayRules, gameEvents, isOver, robustZ, spikeFlags } from './anomaly'

// Reference calculation of the rules author
const REF = join(__dirname, '../../test-reference')

function csv(name: string): string[][] {
  return readFileSync(join(REF, name), 'utf8').trim().split('\n').slice(1).map((line) => line.split(','))
}

const close = (got: number, want: string, what: string): void => {
  if (want === '') return assert.ok(Number.isNaN(got), `${what}: ${got} vs empty`)
  assert.ok(Math.abs(got - Number(want)) <= 1e-9 * Math.max(1, Math.abs(Number(want))), `${what}: ${got} vs ${want}`)
}

test('rules a-c match the reference day', () => {
  const [[, collected]] = csv('flags_input_days.csv')
  const points = new Map<number, { appid: number; groups: Array<{ players: number; maxPlayers: number; bots: number; count: number }> }>()
  for (const [id, appid, , players, bots, max] of csv('flags_input_points.csv')) {
    const s = points.get(Number(id)) ?? { appid: Number(appid), groups: [] }
    s.groups.push({ players: Number(players), maxPlayers: Number(max), bots: Number(bots), count: 1 })
    points.set(Number(id), s)
  }
  const expected = csv('flags_expected.csv')
  assert.equal(points.size, expected.length)
  for (const [id, , kase, n, over, cap, pMin, pMax, flat, share, mean, bots] of expected) {
    const s = points.get(Number(id))!
    const d = dayRules(s.appid, s.groups, Number(collected))
    const what = `${id} (${kase})`
    assert.deepEqual(
      [d.points, d.overPoints, d.cap, d.pMin, d.pMax, d.flat, d.bots],
      [Number(n), Number(over), cap === 'True', Number(pMin), Number(pMax), flat === 'True', bots === 'True'],
      what,
    )
    close(d.botShare, share, `${what} bot share`)
    close(d.botsMean, mean, `${what} bots per collection`)
  }
})

test('no server can hold more players than its engine, whatever limit it reports', () => {
  for (const [appid, limit] of [[10, 32], [240, 65], [730, 65]]) {
    assert.deepEqual([isOver(appid, limit, 255), isOver(appid, limit + 1, 255)], [false, true])
  }
  assert.equal(isOver(440, 200, 255), false)
})

test('rule d matches the reference series', () => {
  const series = (name: string): Map<number, number[]> => {
    const m = new Map<number, number[]>()
    for (const [, id, y] of csv(name)) m.set(Number(id), [...(m.get(Number(id)) ?? []), Number(y)])
    return m
  }
  const servers = series('spike_input_servers.csv')
  const games = series('spike_input_games.csv')
  const appOf = new Map(csv('spike_input_map.csv').map(([id, appid]) => [Number(id), Number(appid)]))
  const hours = [...new Set(csv('spike_input_servers.csv').map(([hour]) => hour))]
  const events = new Map([...games].map(([appid, y]) => [appid, gameEvents(robustZ(y).z)]))

  const results = new Map([...servers].map(([id, y]) => [id, robustZ(y)]))
  for (const [hour, id, , E, sigma, z] of csv('spike_expected_z.csv')) {
    const h = hours.indexOf(hour)
    const r = results.get(Number(id))!
    close(r.E[h], E, `${id} ${hour} E`)
    close(r.sigma[h], sigma, `${id} ${hour} sigma`)
    close(r.z[h], z, `${id} ${hour} z`)
  }

  const got = [...servers].flatMap(([id, y]) => spikeFlags(y, events.get(appOf.get(id)!)!).map((f) => `${id} ${hours[f.hour]} ${f.kind}`))
  const want = csv('spike_expected_flags.csv').map(([id, hour, , , , , kind]) => `${id} ${hour} ${kind}`)
  assert.deepEqual(got.sort(), want.sort())
})

test('rule d checked from a later hour gives the same flags', () => {
  const y = csv('spike_input_servers.csv').filter(([, id]) => id === '24028').map(([, , v]) => Number(v))
  const none = y.map(() => false)
  const from = y.length - 24
  assert.deepEqual(spikeFlags(y, none, from), spikeFlags(y, none).filter((f) => f.hour >= from))
})
