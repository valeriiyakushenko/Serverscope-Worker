import assert from 'node:assert/strict'
import { test } from 'node:test'
import cron from 'node-cron'

import { schedule } from './schedule'

test('a skipped second does not lose a run, and every slot runs exactly once', (t) => {
  const start = Date.UTC(2026, 11, 18, 0, 0, 30)
  let now = start
  const timers: Array<() => void> = []
  t.mock.method(Date, 'now', () => now)
  // node-cron reads the clock with new Date()
  const RealDate = Date
  t.mock.method(globalThis, 'Date', class extends RealDate {
    constructor(value?: number | string) { super(value ?? now) }
  } as DateConstructor)
  t.mock.method(globalThis, 'setTimeout', ((fn: () => void) => { timers.push(fn) }) as unknown as typeof setTimeout)

  const plain: number[] = []
  const collect: number[] = []
  const nightly: number[] = []
  cron.schedule('*/15 * * * *', () => { plain.push(now) })
  schedule('*/15 * * * *', () => { collect.push(now) })
  schedule('10 0 * * *', () => { nightly.push(now) }, { timezone: 'UTC' })

  // a check every 1.3 s skips about every fourth second, never two in a row
  for (const end = start + 24 * 3_600_000; now < end;) {
    now += 1300
    for (const fn of timers.splice(0)) fn()
  }

  const slots = (runs: number[], minutes: number) => runs.map((ms) => Math.floor(ms / (minutes * 60_000)))
  const firstSlot = Math.floor(start / 900_000) + 1
  assert.ok(plain.length < 96, 'the plain pattern must lose runs here, or the test proves nothing')
  assert.deepEqual(slots(collect, 15), Array.from({ length: 96 }, (_, i) => firstSlot + i))
  assert.deepEqual(slots(nightly, 1), [Date.UTC(2026, 11, 18, 0, 10) / 60_000])
})
