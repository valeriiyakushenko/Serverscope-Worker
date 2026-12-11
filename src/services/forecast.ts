// Online forecast models of the block 2 spec (sofia/block2-spec.md, section 2). Pure: an hourly series in, forecasts out.
// A series has one value per hour; NaN marks an hour without any collection ("no data"), which is not 0 players.

export type Model = 'SN24' | 'SN168' | 'HW24' | 'HW168'
export type Params = readonly [alpha: number, beta: number, gamma: number]

export interface Forecast {
  model: Model
  params: Params | null // alpha, beta, gamma of Holt-Winters; null for seasonal naive
  players: number[] // players[k - 1] = forecast for k hours after the last hour of the series
}

export const HORIZON = 168 // 7 days ahead; the first 24 values are the short-term forecast
const FIT_HORIZON = 24 // HW parameters minimise the errors of 1..24-hour forecasts, not of the next hour only
const MIN_HOURS: Record<Model, number> = { SN24: 24, SN168: 168, HW24: 48, HW168: 336 }

// the same grid for every series, in the order of the search: on equal criterion the first set wins
export const GRID: Params[] = []
for (const a of [0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 0.9]) {
  for (const b of [0, 0.001, 0.01, 0.05]) {
    for (const g of [0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 0.9]) if (g <= 1 - a) GRID.push([a, b, g])
  }
}

// The same hour m hours back (2m if k > m, ...); an hour without collection steps one more season back.
export function seasonalNaive(y: number[], m: number, horizon: number): number[] | null {
  const last = y.length - 1
  const out: number[] = []
  for (let k = 1; k <= horizon; k++) {
    let i = last + k - m * Math.ceil(k / m)
    while (i >= 0 && Number.isNaN(y[i])) i -= m
    if (i < 0) return null
    out.push(y[i])
  }
  return out
}

interface State {
  criterion: number
  level: number
  trend: number
  season: Float64Array
}

// Additive Holt-Winters over the whole series with one parameter set. The first season must have no NaN.
function hwPass(y: number[], m: number, [alpha, beta, gamma]: Params): State {
  const n = y.length
  let level = 0
  for (let i = 0; i < m; i++) level += y[i]
  level /= m
  let trend = 0
  const season = new Float64Array(m)
  for (let i = 0; i < m; i++) season[i] = y[i] - level

  let criterion = 0
  // squared errors of the forecasts made from the state after hour t for t+1..t+24, collected hours only
  const book = (t: number): void => {
    const end = Math.min(n - 1, t + FIT_HORIZON)
    for (let j = t + 1; j <= end; j++) {
      if (Number.isNaN(y[j])) continue
      const e = y[j] - (level + (j - t) * trend + season[j % m])
      criterion += e * e
    }
  }

  book(m - 1)
  for (let t = m; t < n; t++) {
    const i = t % m
    if (Number.isNaN(y[t])) {
      level += trend // no collection: carry the state forward
    } else {
      const next = alpha * (y[t] - season[i]) + (1 - alpha) * (level + trend)
      season[i] = gamma * (y[t] - level - trend) + (1 - gamma) * season[i] // old level and trend
      trend = beta * (next - level) + (1 - beta) * trend
      level = next
    }
    book(t)
  }
  return { criterion, level, trend, season }
}

export function holtWinters(y: number[], m: number, horizon: number, grid: Params[] = GRID): { params: Params; criterion: number; players: number[] } {
  let params = grid[0]
  let best = hwPass(y, m, params)
  for (const p of grid.slice(1)) {
    const s = hwPass(y, m, p)
    if (s.criterion < best.criterion) [params, best] = [p, s]
  }
  const last = y.length - 1
  const players = Array.from({ length: horizon }, (_, j) => {
    const k = j + 1
    return Math.max(0, best.level + k * best.trend + best.season[(last + k) % m]) // online is never negative
  })
  return { params, criterion: best.criterion, players }
}

// index of the first m hours in a row that all have a collection, -1 if there are none
function firstFullSeason(y: number[], m: number): number {
  let run = 0
  for (let t = 0; t < y.length; t++) {
    run = Number.isNaN(y[t]) ? 0 : run + 1
    if (run === m) return t - m + 1
  }
  return -1
}

// Every model the history allows. Holt-Winters starts at the first fully collected season of the series.
// More than 6 hours without collection in the last 24: nothing is published, the state after such a gap is unreliable.
export function forecastSeries(y: number[], horizon: number = HORIZON): Forecast[] {
  if (y.slice(-24).filter((v) => Number.isNaN(v)).length > 6) return []
  const out: Forecast[] = []
  for (const m of [24, 168]) {
    const sn = `SN${m}` as Model
    const hw = `HW${m}` as Model
    const naive = y.length >= MIN_HOURS[sn] ? seasonalNaive(y, m, horizon) : null
    if (naive) out.push({ model: sn, params: null, players: naive })
    const start = firstFullSeason(y, m)
    if (start >= 0 && y.length - start >= MIN_HOURS[hw]) {
      const fit = holtWinters(y.slice(start), m, horizon)
      out.push({ model: hw, params: fit.params, players: fit.players })
    }
  }
  return out
}
