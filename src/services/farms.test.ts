import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { FarmLimits, TRACKED_GAMES } from '../config/games'
import { AddressDay, FARM, FarmMark, countAddresses, dayReason, extendMark, isMarked, slotReason } from './farms'
import { DAY_MS } from './storagePartitions'

// Reference calculation in Python: both sides of every limit on made-up addresses, and real collections of two days
const REF = join(__dirname, '../../test-reference')

function csv(name: string): string[][] {
  return readFileSync(join(REF, name), 'utf8').trim().split('\n').slice(1).map((line) => line.split(','))
}

const limitsOf = (appid: string): FarmLimits => TRACKED_GAMES.find((g) => g.appid === Number(appid))!.farmLimits!

test('counts the addresses of one collection like the reference', () => {
  const input = csv('farms_input_servers.csv')
  const got = ['240', '730'].flatMap((appid) => {
    const counts = countAddresses(input.filter((r) => r[0] === appid).map((r) => ({ addr: r[2], players: Number(r[3]) })))
    return [...counts].map(([ip, a]) => [appid, ip, a.servers, a.players, a.playersMax, slotReason(a, limitsOf(appid)) ?? ''].join())
  })
  const want = csv('farms_expected_addresses.csv').map(([appid, , ...rest]) => [appid, ...rest].join())
  assert.deepEqual(got.sort(), want.sort())
})

test('days and marks match the reference, slot by slot', () => {
  const cases = new Map(csv('farms_cases.csv').map(([appid, ip, ...text]) => [`${appid},${ip}`, text.join()]))
  const expectedDays = new Map(csv('farms_expected_days.csv').map(([appid, ip, day, ...rest]) => [`${appid},${ip},${day}`, rest.join()]))
  const expectedMarks = csv('farms_expected_marks.csv')
  const input = csv('farms_input_addresses.csv')
  assert.equal(input.length, expectedMarks.length)

  const days = new Map<string, Map<number, AddressDay>>() // days not closed yet
  const marks = new Map<string, FarmMark[]>()
  const trigger = (key: string, start: number, reason: Parameters<typeof extendMark>[2]): void => {
    const list = marks.get(key) ?? []
    const last = list[list.length - 1]
    const mark = extendMark(last, start, reason)
    marks.set(key, last?.start === mark.start ? [...list.slice(0, -1), mark] : [...list, mark])
  }
  let closed = 0
  const closeDays = (key: string, before: number): void => {
    for (const [day, sums] of days.get(key) ?? []) {
      if (day + DAY_MS > before) continue
      days.get(key)!.delete(day)
      closed++
      const reason = dayReason(sums)
      const id = `${key},${new Date(day).toISOString().replace('.000', '')}`
      assert.equal([sums.slots, sums.servers, sums.players, reason ?? ''].join(), expectedDays.get(id), id)
      if (reason) trigger(key, day + DAY_MS, reason)
    }
  }

  input.forEach(([appid, ip, slot, servers, players, playersMax], i) => {
    const key = `${appid},${ip}`
    const [wantAppid, wantIp, wantSlot, now, farm, until] = expectedMarks[i]
    assert.deepEqual([appid, ip, slot], [wantAppid, wantIp, wantSlot])
    const t = Date.parse(slot)
    closeDays(key, t)

    const a = { servers: Number(servers), players: Number(players), playersMax: Number(playersMax) }
    const reason = slotReason(a, limitsOf(appid))
    if (reason) trigger(key, t, reason)

    const day = Math.floor(t / DAY_MS) * DAY_MS
    if (!days.has(key)) days.set(key, new Map())
    const sums = days.get(key)!.get(day) ?? { slots: 0, servers: 0, players: 0 }
    days.get(key)!.set(day, { slots: sums.slots + 1, servers: sums.servers + a.servers, players: sums.players + a.players })

    const mark = marks.get(key)?.at(-1)
    const label = `${key} at ${slot}: ${cases.get(key)}`
    assert.equal(reason ?? '', now, label)
    assert.equal(mark?.until ?? NaN, Date.parse(until), label)
    assert.equal(isMarked(mark, t), farm === '1', label)
  })
  for (const key of days.keys()) closeDays(key, Infinity)
  assert.equal(closed, expectedDays.size)

  // hours are rolled up later: the spans that are left in the end must give the same answer for every past slot
  for (const [appid, ip, slot, , farm] of expectedMarks) {
    const past = (marks.get(`${appid},${ip}`) ?? []).filter((m) => isMarked(m, Date.parse(slot)))
    assert.equal(past.length, Number(farm), `${appid},${ip} at ${slot}`)
  }
})

test('a new mark starts only after the last one has run out', () => {
  const first = extendMark(undefined, 0, 'max')
  assert.deepEqual(first, { start: 0, until: FARM.keepMs, reason: 'max' })
  assert.deepEqual(extendMark(first, DAY_MS, 'many'), { start: 0, until: DAY_MS + FARM.keepMs, reason: 'many' })
  assert.deepEqual(extendMark(first, FARM.keepMs, 'many'), { start: 0, until: 2 * FARM.keepMs, reason: 'many' }) // no gap
  assert.deepEqual(extendMark(first, FARM.keepMs + 1, 'many'), { start: FARM.keepMs + 1, until: 2 * FARM.keepMs + 1, reason: 'many' })
})

test('a day checked late neither moves the start of a mark nor shortens it', () => {
  const mark = extendMark(undefined, 10 * DAY_MS, 'max')
  assert.deepEqual(extendMark(mark, 9 * DAY_MS, 'day_one'), mark)
  assert.deepEqual(extendMark(mark, DAY_MS, 'day_one'), mark) // days 8-10 were never marked
  const extended = extendMark(mark, 15 * DAY_MS, 'many')
  assert.deepEqual(extendMark(extended, 14 * DAY_MS, 'day_one'), extended) // between the start and the latest trigger
  // a day and the first collection after it fire at the same midnight: the collection comes last
  assert.equal(extendMark(extendMark(undefined, DAY_MS, 'day_full'), DAY_MS, 'max').reason, 'max')
  // several days checked at once after a stop: each from its own midnight, without a hole
  const stopped = extendMark(extendMark(undefined, DAY_MS, 'day_one'), 2 * DAY_MS, 'day_full')
  assert.deepEqual(stopped, { start: DAY_MS, until: 2 * DAY_MS + FARM.keepMs, reason: 'day_full' })
})

test('the first condition gives the reason, in every game with farms', () => {
  for (const [appid, many, max] of [['10', 20, 32], ['240', 20, 65], ['730', 100, 65]] as const) {
    const reason = (servers: number, players: number, playersMax: number): string | null =>
      slotReason({ servers, players, playersMax }, limitsOf(appid))
    assert.equal(reason(many, 30 * many, max + 1), 'max')
    assert.equal(reason(many, 30 * many, max), 'many')
    assert.equal(reason(5, 150, max), 'small_full')
    assert.equal(reason(1, max, max), null)
  }
})
