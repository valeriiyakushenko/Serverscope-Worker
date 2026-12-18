import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { Flag, penalizedServers, rankV2 } from './rankingV2'

// Reference calculation of the rating author: one game, one day, 150 servers.
const REF = join(__dirname, '../../test-reference')

function csv(name: string): string[][] {
  return readFileSync(join(REF, name), 'utf8').trim().split('\n').slice(1).map((line) => line.split(','))
}

test('matches the reference calculation', () => {
  const collected = new Map(csv('rating_v2_input_days.csv').map(([day, c]) => [day, Number(c)]))
  const servers = csv('rating_v2_input_servers.csv').map(([id, flag]) => ({ serverId: Number(id), flag: (flag || undefined) as Flag | undefined }))
  const rows = csv('rating_v2_input_daily.csv').map(([id, day, p, s]) => ({ serverId: Number(id), day, playersSum: Number(p), samples: Number(s) }))
  const expected = csv('rating_v2_expected.csv')

  const result = rankV2(collected, servers, rows, { hard: 1, soft: 0.2 })
  assert.ok(result)
  assert.equal(result.length, expected.length)
  expected.forEach(([id, L, U, z, penalty, score, rank], i) => {
    const r = result[i]
    assert.equal(i + 1, Number(rank))
    assert.equal(r.serverId, Number(id), `server at rank ${rank}`)
    for (const [got, want] of [[r.level, L], [r.uptime, U], [r.levelNorm, z], [r.penalty, penalty], [r.score, score]] as const) {
      assert.ok(Math.abs(got - Number(want)) <= 1e-9, `server ${id}: ${got} vs ${want}`)
    }
  })
})

test('fewer than 5 usable days: no ranking', () => {
  const collected = new Map([['2026-12-01', 96], ['2026-12-02', 96], ['2026-12-03', 96], ['2026-12-04', 87], ['2026-12-05', 96]])
  assert.equal(rankV2(collected, [{ serverId: 1 }], [], { hard: 1, soft: 0.2 }), null)
})

test('penalty: a hard rule on 2 days, flat days with 1-3 players do not count', () => {
  const flat = (serverId: number, ...days: number[]) => days.map((pMax) => ({ serverId, rule: 'flat' as const, pMax }))
  const cap = (serverId: number, days: number) => Array.from({ length: days }, () => ({ serverId, rule: 'cap' as const, pMax: null }))
  const penalized = penalizedServers([
    ...flat(1, 3, 3, 3, 3, 3, 3, 3), // small all week
    ...flat(2, 4, 4),
    ...flat(3, 3, 3, 4), // only one day counts
    ...cap(4, 2),
    ...cap(5, 1),
    ...cap(6, 1), ...flat(6, 60), // two rules, one day each
  ])
  assert.deepEqual([...penalized], [2, 4])
})
