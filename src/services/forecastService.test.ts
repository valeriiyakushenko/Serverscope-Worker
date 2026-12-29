import { TestContext, test } from 'node:test'
import assert from 'node:assert/strict'

import { AppDataSource } from '../config/database'
import { TRACKED_GAMES } from '../config/games'
import { logger } from '../logger'
import { SERIES_START, runForecastJob } from './forecastService'
import { DAY_MS, HOUR_MS } from './storagePartitions'

const CS2 = 730
const SERVER = 1
const START = TRACKED_GAMES.find((g) => g.appid === CS2)!.forecastStart!

interface Night {
  from: Map<number, number> // appid -> first hour the series was read from
  models: Map<string, string[]> // 'game <appid>' or 'server <appid>' -> saved models
  errors: string[]
}

// One nightly run 12 minutes after `to`. Every hour of every game has 4 collections of 40 players, 10 of them on its one server
async function night(t: TestContext, to: number): Promise<Night> {
  const result: Night = { from: new Map(), models: new Map(), errors: [] }
  let appid = 0
  t.mock.timers.enable({ apis: ['Date'], now: to + 12 * 60_000 })
  const query = t.mock.method(AppDataSource, 'query', async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM storage_state')) return [{ done_until: new Date(to) }]
    if (sql.includes('FROM server_rankings_v2')) return [{ id: SERVER }]
    const [from, end] = [(params[1] as Date).getTime(), (params[2] as Date).getTime()]
    const hours = Array.from({ length: (end - from) / HOUR_MS }, (_, i) => new Date(from + i * HOUR_MS))
    if (sql.includes('FROM online_hourly')) return hours.map((hour) => ({ id: SERVER, hour, players: 40 }))
    appid = params[0] as number
    result.from.set(appid, from)
    return hours.map((hour) => ({ hour, players: 160, samples: 4 }))
  })
  const db = {
    query: async (_sql: string, params: unknown[]) => {
      for (let i = 0; i < params.length; i += 8) {
        const key = `${params[i]} ${appid}`
        result.models.set(key, [...(result.models.get(key) ?? []), params[i + 2] as string])
        assert.equal((params[i + 3] as Date).getTime(), to)
      }
    },
  }
  const transaction = t.mock.method(AppDataSource, 'transaction', async (run: (db: unknown) => Promise<void>) => run(db))
  const error = t.mock.method(logger, 'error', (message: string) => { result.errors.push(message) })

  await runForecastJob()

  for (const m of [query, transaction, error]) m.mock.restore()
  t.mock.timers.reset()
  return result
}

const others = TRACKED_GAMES.map((g) => g.appid).filter((id) => id !== CS2)
// the window every game had before one of them got its own start
const usual = (to: number): number => Math.max(SERIES_START, to - 28 * DAY_MS)

test('only Counter-Strike 2 has its own start of the series, at midnight UTC', () => {
  assert.deepEqual(TRACKED_GAMES.filter((g) => g.forecastStart !== undefined).map((g) => g.appid), [CS2])
  assert.equal(START % DAY_MS, 0)
})

// the night the series starts (0 hours) and the one before it, when the start is still ahead
for (const [name, to] of [['0 hours', START], ['a start that is still ahead', START - DAY_MS]] as const) {
  test(`a game with ${name} is skipped without an error, the others get their forecasts`, async (t) => {
    const { from, models, errors } = await night(t, to)
    assert.deepEqual(errors, [])
    assert.deepEqual([...from], others.map((id) => [id, usual(to)]))
    assert.deepEqual([...models.keys()].sort(), others.flatMap((id) => [`game ${id}`, `server ${id}`]).sort())
  })
}

test('the forecasts of a game come back as its new series grows', async (t) => {
  const expected: Array<[days: number, models: string[]]> = [
    [1, ['SN24']],
    [2, ['SN24', 'HW24']],
    [7, ['SN24', 'HW24', 'SN168']],
    [14, ['SN24', 'HW24', 'SN168', 'HW168']],
  ]
  for (const [days, list] of expected) {
    const to = START + days * DAY_MS
    const { from, models, errors } = await night(t, to)
    assert.deepEqual(errors, [])
    assert.equal(from.get(CS2), START)
    assert.deepEqual([models.get(`game ${CS2}`), models.get(`server ${CS2}`)], [list, list], `${days} day(s)`)
    assert.deepEqual(others.map((id) => from.get(id)), others.map(() => usual(to)))
  }
})

test('after 28 days the window moves on from the start of the game', async (t) => {
  const to = START + 30 * DAY_MS
  assert.equal((await night(t, to)).from.get(CS2), to - 28 * DAY_MS)
})
