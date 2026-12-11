import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { forecastSeries, GRID, holtWinters } from './forecast'

// Reference calculation of the forecast author: Valheim, 336 hours, 24 hours ahead; the gap variant has 3 hours
// without collection. It lives next to the repository, not in it, so a clone without it skips the test.
const REF = join(__dirname, '../../../sofia/reference')

function csv(name: string): Array<Record<string, string>> {
  const [head, ...lines] = readFileSync(join(REF, name), 'utf8').trim().split('\n')
  const keys = head.split(',')
  return lines.map((line) => Object.fromEntries(line.split(',').map((v, i) => [keys[i], v])))
}

for (const name of ['forecast', 'forecast_gap']) {
  test(`matches the reference calculation: ${name}`, { skip: !existsSync(REF) && `no reference at ${REF}` }, () => {
    assert.deepEqual(GRID, csv('forecast_grid.csv').map((r) => [Number(r.alpha), Number(r.beta), Number(r.gamma)]))
    const y = csv(`${name}_input.csv`).map((r) => (r.observed === '1' ? Number(r.y) : NaN))
    const expected = csv(`${name}_expected.csv`)
    const params = csv(`${name}_params.csv`)

    const got: Record<string, number[]> = {}
    for (const f of forecastSeries(y, 24)) got[f.model] = f.players
    for (const m of [24, 168]) {
      const fit = holtWinters(y, m, 24)
      const fixed = holtWinters(y, m, 24, [[0.3, 0.01, 0.1]])
      got[`HW${m}_fixed`] = fixed.players
      for (const [model, r] of [[`HW${m}`, fit], [`HW${m}_fixed`, fixed]] as const) {
        const want = params.find((p) => p.model === model)!
        assert.deepEqual(r.params, [Number(want.alpha), Number(want.beta), Number(want.gamma)], model)
        assert.ok(Math.abs(r.criterion / Number(want.criterion) - 1) <= 1e-9, `${model} criterion ${r.criterion} vs ${want.criterion}`)
      }
    }
    for (const model of ['SN24', 'SN168', 'HW24', 'HW168', 'HW24_fixed', 'HW168_fixed']) {
      expected.forEach((row, i) => {
        assert.ok(Math.abs(got[model][i] - Number(row[model])) <= 1e-9, `${model} k=${row.k}: ${got[model][i]} vs ${row[model]}`)
      })
    }
  })
}

test('history limits and the gap rule', () => {
  const day = Array.from({ length: 24 }, (_, h) => 100 + h)
  const days = (n: number): number[] => Array.from({ length: n }, () => day).flat()
  const models = (y: number[]): string[] => forecastSeries(y, 24).map((f) => f.model)

  assert.deepEqual(models(days(1).slice(1)), [])
  assert.deepEqual(models(days(2).slice(1)), ['SN24']) // 47 hours: HW24 needs 48
  assert.deepEqual(models(days(7)), ['SN24', 'HW24', 'SN168'])
  assert.deepEqual(models(days(14)), ['SN24', 'HW24', 'SN168', 'HW168'])

  // a gap in the first season moves the start of Holt-Winters to the first full season after it
  const early = days(14)
  early[3] = NaN
  assert.deepEqual(models(early), ['SN24', 'HW24', 'SN168'])

  // 7 hours without collection in the last day: nothing is published
  const late = days(14)
  late.fill(NaN, late.length - 7)
  assert.deepEqual(models(late), [])
  late[late.length - 1] = 1
  assert.deepEqual(models(late), ['SN24', 'HW24', 'SN168', 'HW168'])
})
