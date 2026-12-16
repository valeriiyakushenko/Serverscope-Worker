import { test } from 'node:test'
import assert from 'node:assert/strict'

import { becameActive, isCutShort, statusEvents, topEnteredEvents } from './events'

const seen = new Date('2026-12-16T10:00:00Z')
const server = (id: number, isOnline: boolean) => ({ id, address: `10.0.0.${id}:27015`, name: `s${id}`, rank: id, isOnline, lastSeenAt: seen })
const answer = new Map([['10.0.0.1:27015', 5], ['10.0.0.2:27015', 7]])

test('only a change of state gives an event', () => {
  const before = [server(1, true), server(2, false), server(3, true), server(4, false)]
  assert.deepEqual(statusEvents(730, before, answer, true), [
    { type: 'server.online', serverId: 2, appid: 730, payload: { name: 's2', rank: 2, players: 7 } },
    { type: 'server.offline', serverId: 3, appid: 730, payload: { name: 's3', rank: 3, lastSeenAt: seen } },
  ])
})

test('an incomplete answer gives online events and no offline ones', () => {
  const events = statusEvents(730, [server(2, false), server(3, true)], answer, false)
  assert.deepEqual(events.map((e) => [e.type, e.serverId]), [['server.online', 2]])
})

test('an answer is cut short below three quarters of the largest one of the last hour', () => {
  assert.equal(isCutShort(3998, [9709, 9717, 9400, 9241]), true) // CS2, 15 Dec 23:15 UTC
  assert.equal(isCutShort(3765, [9400, 9241, 3998, 2138]), true) // the third short answer in a row
  assert.equal(isCutShort(75, [100, 90]), false)
  assert.equal(isCutShort(10, []), false) // nothing to compare with after a start
})

test('entering the top 10: not for servers already in it, not for the first ranking', () => {
  const before = [{ id: 1, name: 'a', rank: 10 }, { id: 2, name: 'b', rank: 11 }, { id: 3, name: 'c', rank: 0 }, { id: 4, name: 'd', rank: 1 }]
  assert.deepEqual(topEnteredEvents(730, before, [2, 1, 3]).map((e) => [e.serverId, e.payload]), [
    [2, { name: 'b', rank: 1, previousRank: 11 }],
    [3, { name: 'c', rank: 3, previousRank: null }],
  ])
  assert.deepEqual(topEnteredEvents(730, before.filter((s) => s.id === 3), [3]), [])
})

test('a rule becomes active once: hard on the 2nd day of 7, soft on the 3rd', () => {
  assert.equal(becameActive('hard', [0]), false)
  assert.equal(becameActive('hard', [0, 6]), true)
  assert.equal(becameActive('hard', [0, 7]), false) // 8 days apart never share a window
  assert.equal(becameActive('hard', [0, 1, 2]), false) // active since yesterday
  assert.equal(becameActive('hard', [0, 1, 7]), false) // yesterday's window had days 1 and 7
  assert.equal(becameActive('soft', [0, 1]), false)
  assert.equal(becameActive('soft', [0, 1, 4]), true)
  assert.equal(becameActive('soft', [1, 2, 4]), false) // did not fire today
})
