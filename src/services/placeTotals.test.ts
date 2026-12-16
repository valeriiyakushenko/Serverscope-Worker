import { test } from 'node:test'
import assert from 'node:assert/strict'

import { placeTotals } from './placeTotals'

const points = [
  { appid: 730, map: 'de_dust2', region: 3, players: 10 },
  { appid: 730, map: 'de_dust2', region: 255, players: 5 },
  { appid: 730, map: 'DE_DUST2', region: 3, players: 1 },
  { appid: 240, map: 'de_dust2', region: 3, players: 7 }, // the same map of another game
  { appid: 240, map: '', region: 3, players: 2 },
]

test('players and servers are summed per game and map', () => {
  assert.deepEqual(placeTotals(points, 'map'), [
    { appid: 730, place: 'de_dust2', players: 15, servers: 2 },
    { appid: 730, place: 'DE_DUST2', players: 1, servers: 1 },
    { appid: 240, place: 'de_dust2', players: 7, servers: 1 },
    { appid: 240, place: '', players: 2, servers: 1 },
  ])
})

test('players and servers are summed per game and region', () => {
  assert.deepEqual(placeTotals(points, 'region'), [
    { appid: 730, place: 3, players: 11, servers: 2 },
    { appid: 730, place: 255, players: 5, servers: 1 },
    { appid: 240, place: 3, players: 9, servers: 2 },
  ])
})
