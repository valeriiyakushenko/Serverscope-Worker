import { test } from 'node:test'
import assert from 'node:assert/strict'

import { backfillDays, isSafeHour, seenServers } from './backfillRankingsV2'

test('backfill covers 26.11-09.12 and never a live day', () => {
  const days = backfillDays().map((d) => d.toISOString())
  assert.equal(days.length, 14)
  assert.equal(days[0], '2026-11-26T00:00:00.000Z')
  assert.equal(days[13], '2026-12-09T00:00:00.000Z')
})

test('backfill stays away from the night jobs', () => {
  const at = (time: string) => isSafeHour(new Date(`2026-12-19T${time}:00Z`))
  assert.deepEqual(['00:10', '02:59', '03:00', '22:59', '23:00'].map(at), [false, false, true, true, false])
})

test('only servers seen in the 48 hours before the day are ranked', () => {
  const row = (serverId: number, day: string) => ({ serverId, day, playersSum: 10, samples: 4 })
  const rows = [row(1, '2026-11-23'), row(2, '2026-11-24'), row(3, '2026-11-25'), row(3, '2026-11-24')]
  assert.deepEqual(seenServers(rows, new Date('2026-11-26T00:00:00Z')), [{ serverId: 2 }, { serverId: 3 }])
})
