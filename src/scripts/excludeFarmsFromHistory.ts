import 'reflect-metadata'
import 'dotenv/config'

import type { EntityManager } from 'typeorm'

import { COPY_NETWORKS } from '../config/copyNetworks'
import { AppDataSource } from '../config/database'
import { FarmLimits, TRACKED_GAMES } from '../config/games'
import { FlagRow, GameHour, gameSeries } from '../services/anomalyService'
import { FARM, StoredMark, fire, markDays, slotReason } from '../services/farms'
import { SERIES_START } from '../services/forecastService'
import { DAY_MS, HOUR_MS, startOfDay, startOfHour } from '../services/storagePartitions'
import { countedPointsSql } from '../services/storageService'

// Takes farms and copies out of the online history of the games that have farms: game_hourly and region_hourly from
// SERIES_START to the last hour rolled up before the first --write, and the game_anomaly flags up to the last flagged
// day. The Worker must leave farms out already (storage_state 'farms_excluded'); the hours it has made since are taken
// too, because it did not know the marks of the past. The map of a past point is not known, so map_hourly stays as it is.
//   node dist/scripts/excludeFarmsFromHistory.js            reads only: checks the known numbers and prints the change
//   node dist/scripts/excludeFarmsFromHistory.js --write    saves it in one transaction; a second run changes nothing
//   node dist/scripts/excludeFarmsFromHistory.js --undo     puts the old rows back
// Safe next to a running Worker: collections go on. Only the save itself, a few seconds, takes the lock of the hourly
// rollup and gives up if that is running. The first --write must start and end inside one hour, after the rollup of the
// hour before: from the hour after 'farms_history_end' on, maps and regions know every mark. So start it at about :10.
// The hour of the --write itself stays mixed in map_hourly and region_hourly: they grow with every collection, and those
// before the save did not know the marks of the past. game_hourly is rolled up after that hour, with all the marks.
//
// Where the old values are: *_before_farms; for the flags, rows of anomaly_flags with series_id = -appid.
// storage_state 'farms_history' = the change is in place; its time is the first mark set by the Worker itself. Marks that
// start earlier come from this script: the past is marked by hourly rows, whose means stand in for single collections.
// 'farms_history_end' = how far the hours and the flags are changed, the same for a second run.

const GAMES = TRACKED_GAMES.filter((g) => g.farmLimits !== undefined)
const APPIDS = GAMES.map((g) => g.appid)
const LOCK_STORAGE = 2 // the same as in index.ts
const STATE_EXCLUDED = 'farms_excluded'
const STATE_HISTORY = 'farms_history'
const STATE_END = 'farms_history_end'

export interface Totals { players: number; servers: number; max: number }

// Known totals of single hours, calculated apart from this code. [players, servers, most players in one collection]
// Only of whole games: a server counts in the region it has now, so the regions of a past hour change from run to run
type Known = [players: number, servers?: number, max?: number]
const CHECKS: Array<{ appid: number; hour: string; farms?: Known; counted: Known }> = [
  { appid: 240, hour: '2026-12-10T03:00:00Z', counted: [3_787] },
  { appid: 240, hour: '2026-12-24T18:00:00Z', counted: [9_344] },
  { appid: 730, hour: '2026-11-20T18:00:00Z', farms: [133_176, 19_800, 34_089], counted: [129_288, 19_384, 33_246] },
  { appid: 730, hour: '2026-12-10T03:00:00Z', farms: [24_660, 4_594, 6_252], counted: [24_302, 4_251, 6_157] },
  { appid: 730, hour: '2026-12-23T12:00:00Z', farms: [96_681, 14_328, 25_715], counted: [93_560, 13_914, 24_803] },
  { appid: 730, hour: '2026-12-24T18:00:00Z', farms: [115_245, 16_413, 29_511], counted: [115_237, 16_411, 29_507] },
]
// A server that Steam lists under another game later takes its whole past there: 1 %, but never less than these
const TOLERANCE = [10, 10, 5]

export const matches = (got: Totals | undefined, want: Known): boolean =>
  got !== undefined && [got.players, got.servers, got.max].every((x, i) => want[i] === undefined || Math.abs(x - want[i]!) <= Math.max(TOLERANCE[i]!, 0.01 * want[i]!))

// ---- marks of the past

// One address in one hour: n = collections that listed it, servers and players summed over them
export interface AddressHour { ip: string; hour: Date; n: number; servers: number; players: number; max: number }

// Marks of one game from its hourly rows, day by day in order. `until`: the Worker sets the marks itself from there on
export class PastMarks {
  readonly spans = new Map<string, StoredMark>()
  private readonly latest = new Map<string, StoredMark>()

  constructor(private readonly limits: FarmLimits, private readonly until: number) {}

  addDay(dayStart: Date, rows: AddressHour[]): void {
    const day = dayStart.getTime()
    const sums = new Map<string, { ip: string; day: number; slots: number; servers: number; players: number }>()
    for (const r of [...rows].sort((a, b) => a.hour.getTime() - b.hour.getTime())) {
      if (r.hour.getTime() >= this.until) continue
      const reason = slotReason({ servers: r.servers / r.n, players: r.players / r.n, playersMax: r.max }, this.limits)
      if (reason) fire(this.latest, this.spans, r.hour.getTime(), { ip: r.ip, reason, slots: r.n, servers: r.servers, players: r.players, playersMax: r.max })
      const sum = sums.get(r.ip) ?? { ip: r.ip, day, slots: 0, servers: 0, players: 0 }
      sums.set(r.ip, { ...sum, slots: sum.slots + r.n, servers: sum.servers + r.servers, players: sum.players + r.players })
    }
    if (day + DAY_MS >= this.until) return
    for (const m of markDays([...sums.values()], this.latest)) this.spans.set(`${m.ip} ${m.start}`, m)
  }
}

const ADDRESS_HOURS_SQL = `
  SELECT s.appid, s.ip, h.hour, MAX(h.samples)::int AS n, SUM(h.samples)::int AS servers,
         SUM(h.players_sum)::float8 AS players, MAX(h.players_max)::int AS max
  FROM online_hourly h JOIN servers s ON s.id = h.server_id
  WHERE s.appid IN (${APPIDS.join(', ')}) AND h.hour >= $1 AND h.hour < $2
  GROUP BY 1, 2, 3`

// ---- totals of the past

// One region of a game in one collection: all points, without farms, and without farms and copies
export interface SlotRow {
  appid: number; slot: Date; region: number
  players: number; servers: number
  noFarmsPlayers: number; noFarmsServers: number
  allPlayers: number; allServers: number
}

const SLOTS_SQL = `
  SELECT appid, slot, region,
         COALESCE(SUM(players) FILTER (WHERE counted), 0)::int AS players, COUNT(*) FILTER (WHERE counted)::int AS servers,
         COALESCE(SUM(players) FILTER (WHERE NOT farm), 0)::int AS "noFarmsPlayers", COUNT(*) FILTER (WHERE NOT farm)::int AS "noFarmsServers",
         SUM(players)::int AS "allPlayers", COUNT(*)::int AS "allServers"
  FROM (${countedPointsSql(
    'online_records',
    '(SELECT * FROM jsonb_to_recordset($4::jsonb) AS j (appid int, ip text, started_at timestamptz, until timestamptz))',
    APPIDS,
  )}) points
  GROUP BY 1, 2, 3`

const hourOf = (t: Date): number => Math.floor(t.getTime() / HOUR_MS) * HOUR_MS
const gameKey = (appid: number, hour: number): string => `${appid} ${hour}`
const regionKey = (appid: number, hour: number, region: number): string => `${appid} ${hour} ${region}`

// Hourly totals by key: the sums over the slots of the hour and the largest slot
export function hourTotals(rows: SlotRow[], key: (r: SlotRow) => string, players: keyof SlotRow, servers: keyof SlotRow): Map<string, Totals> {
  const slots = new Map<string, Map<number, { players: number; servers: number }>>()
  for (const r of rows) {
    const k = key(r)
    if (!slots.has(k)) slots.set(k, new Map())
    const sum = slots.get(k)!.get(r.slot.getTime()) ?? { players: 0, servers: 0 }
    slots.get(k)!.set(r.slot.getTime(), { players: sum.players + (r[players] as number), servers: sum.servers + (r[servers] as number) })
  }
  return new Map([...slots].map(([k, bySlot]) => {
    const sums = [...bySlot.values()]
    return [k, {
      players: sums.reduce((n, s) => n + s.players, 0), servers: sums.reduce((n, s) => n + s.servers, 0), max: Math.max(...sums.map((s) => s.players)),
    }]
  }))
}

// region_hourly starts inside an hour: its row covers only the last collections of that hour
export function lastSlots(rows: SlotRow[], collections: Map<string, number>): SlotRow[] {
  const slots = new Map<string, number[]>()
  for (const r of rows) {
    const k = gameKey(r.appid, hourOf(r.slot))
    if (!slots.has(k)) slots.set(k, [])
    if (!slots.get(k)!.includes(r.slot.getTime())) slots.get(k)!.push(r.slot.getTime())
  }
  return rows.filter((r) => {
    const k = gameKey(r.appid, hourOf(r.slot))
    const later = slots.get(k)!.filter((t) => t > r.slot.getTime()).length
    return later < (collections.get(k) ?? 0)
  })
}

// ---- the change

interface HourRow { appid: number; hour: Date; region: number; players: number; servers: number; max: number; samples: number; saved: boolean }

// A stored total must be everything the points hold, or they are not the points behind this row. An hour rolled up after
// farms were left out (clean) lies between that and what counts now: the Worker had fewer marks
export function fits(stored: number, all: number, counted: number, clean: boolean): boolean {
  const slack = Math.max(100, 0.01 * stored)
  return stored <= all + slack && stored >= (clean ? counted : all) - slack
}

export interface Change {
  end: Date
  firstMark: Date
  marks: Array<StoredMark & { appid: number }>
  game: Array<{ old: HourRow; now: Totals }>
  region: Array<{ old: HourRow; now: Totals }>
  flags: FlagRow[]
  flagDays: Date
  problems: string[]
}

const ZERO: Totals = { players: 0, servers: 0, max: 0 }

// The regions of an hour must add up to its game exactly, whatever regions the servers have now. `covered` = the points of
// the collections that region_hourly holds. The one known gap: a server that has since moved to a region without a row in
// that hour. Rows are not added, so it drops out of the regions; such hours are noted, and a gap above the tolerance of
// the known totals is a problem
export function checkRegions(covered: SlotRow[], game: Change['game'], region: Change['region']): { notes: string[]; problems: string[] } {
  const [notes, problems]: [string[], string[]] = [[], []]
  const byGame = (r: SlotRow): string => gameKey(r.appid, hourOf(r.slot))
  const rows = new Map<string, Change['region']>()
  for (const r of region) {
    const k = gameKey(r.old.appid, r.old.hour.getTime())
    rows.set(k, [...(rows.get(k) ?? []), r])
  }
  const saved = new Set(region.map((r) => regionKey(r.old.appid, r.old.hour.getTime(), r.old.region)))
  const rowless = hourTotals(covered.filter((r) => !saved.has(regionKey(r.appid, hourOf(r.slot), r.region))), byGame, 'players', 'servers')
  const coveredGame = hourTotals(covered, byGame, 'players', 'servers')
  for (const { old, now } of game) {
    const k = gameKey(old.appid, old.hour.getTime())
    const regions = rows.get(k)
    if (!regions) continue
    // region_hourly may have missed a collection of the hour, then only the others can be compared
    const want = Math.max(...regions.map((r) => r.old.samples)) < old.samples ? coveredGame.get(k) ?? ZERO : now
    const sum = { players: regions.reduce((n, r) => n + r.now.players, 0), servers: regions.reduce((n, r) => n + r.now.servers, 0) }
    const gap = rowless.get(k) ?? ZERO
    const text = `${old.appid} ${old.hour.toISOString()}: the regions add up to ${sum.players} / ${sum.servers}, the game has ${want.players} / ${want.servers}`
    const exact = sum.players + gap.players === want.players && sum.servers + gap.servers === want.servers
    if (!exact || !matches({ ...sum, max: 0 }, [want.players, want.servers])) problems.push(text)
    else if (gap.servers > 0) notes.push(text)
  }
  return { notes, problems }
}

// The rows as they were before the first write, whether it has happened or not
const hoursSql = (table: string, region: string, join: string): string => `
  SELECT t.appid, t.hour, ${region} AS region, COALESCE(b.players_sum, t.players_sum)::float8 AS players,
         COALESCE(b.servers_sum, t.servers_sum) AS servers, COALESCE(b.players_max, t.players_max) AS max, t.samples, b.appid IS NOT NULL AS saved
  FROM ${table} t LEFT JOIN ${table}_before_farms b ON b.appid = t.appid AND b.hour = t.hour ${join}
  WHERE t.appid IN (${APPIDS.join(', ')}) AND t.hour >= $1 AND t.hour < $2
  ORDER BY t.appid, t.hour`

async function readStates(): Promise<Map<string, Date>> {
  const rows = await AppDataSource.query<Array<{ name: string; done_until: Date }>>('SELECT name, done_until FROM storage_state')
  return new Map(rows.map((r) => [r.name, r.done_until]))
}

// Until the hour before this one is rolled up, `end` lies too far back: maps of the hours since then still hold farms
const isLate = (end: Date): boolean => end.getTime() !== startOfHour(new Date()).getTime()
const LATE = 'the hours are not rolled up to the start of this hour: start again right after the next rollup'

async function calculate(): Promise<Change> {
  const problems: string[] = []
  const states = await readStates()
  const hourly = states.get('hourly') ?? new Date(SERIES_START)
  const end = states.get(STATE_END) ?? hourly
  const excluded = states.get(STATE_EXCLUDED)
  if (!excluded) problems.push('the Worker does not leave farms out yet: the hours after this run would bring them back')
  else if (end < excluded) problems.push(`hours are rolled up only to ${end.toISOString()}, run again after ${excluded.toISOString()}`)
  const flagDays = startOfDay(end)
  if (!states.has(STATE_HISTORY) && isLate(end)) problems.push(LATE)
  if ((states.get('flags') ?? new Date(0)) < flagDays) problems.push('the anomaly flags of the days before are not calculated yet')
  if (COPY_NETWORKS.length === 0) problems.push('COPY_NETWORKS is empty')

  const own = await AppDataSource.query<Array<{ appid: number; ip: string; started_at: Date; until: Date }>>(
    `SELECT appid, ip, started_at, until FROM farm_marks WHERE appid IN (${APPIDS.join(', ')})`,
  )
  const firstMark = states.get(STATE_HISTORY) ?? own.reduce((min, m) => (m.started_at < min ? m.started_at : min), end)

  const past = new Map(GAMES.map((g) => [g.appid, new PastMarks(g.farmLimits!, firstMark.getTime())]))
  const slots: SlotRow[] = []
  for (let t = startOfDay(new Date(SERIES_START)).getTime(); t < end.getTime(); t += DAY_MS) {
    const [from, to] = [new Date(Math.max(t, SERIES_START)), new Date(Math.min(t + DAY_MS, end.getTime()))]
    const hours = await AppDataSource.query<Array<AddressHour & { appid: number }>>(ADDRESS_HOURS_SQL, [from, to])
    for (const [appid, marks] of past) marks.addDay(new Date(t), hours.filter((h) => h.appid === appid))
    const marks = [
      ...[...past].flatMap(([appid, p]) => [...p.spans.values()].map((m) => ({ appid, ip: m.ip, started_at: new Date(m.start), until: new Date(m.until) }))),
      ...own,
    ].filter((m) => m.started_at < to && m.until > from)
    slots.push(...await AppDataSource.query<SlotRow[]>(SLOTS_SQL, [from, to, COPY_NETWORKS, JSON.stringify(marks)]))
    console.log(`read ${from.toISOString().slice(0, 10)}, ${marks.length} marks`)
  }

  const gameRows = await AppDataSource.query<HourRow[]>(hoursSql('game_hourly', '0', ''), [new Date(SERIES_START), end])
  const regionRows = await AppDataSource.query<HourRow[]>(hoursSql('region_hourly', 't.region', 'AND b.region = t.region'), [new Date(SERIES_START), end])
  const byGame = (r: SlotRow): string => gameKey(r.appid, hourOf(r.slot))
  const byRegion = (r: SlotRow): string => regionKey(r.appid, hourOf(r.slot), r.region)
  const collections = new Map<string, number>()
  for (const r of regionRows) {
    const k = gameKey(r.appid, r.hour.getTime())
    collections.set(k, Math.max(collections.get(k) ?? 0, r.samples))
  }
  const counted = hourTotals(slots, byGame, 'players', 'servers')
  const covered = lastSlots(slots, collections)
  const countedRegions = hourTotals(covered, byRegion, 'players', 'servers')
  const game = gameRows.map((old) => ({ old, now: counted.get(gameKey(old.appid, old.hour.getTime())) ?? ZERO }))
  const region = regionRows.map((old) => ({ old, now: countedRegions.get(regionKey(old.appid, old.hour.getTime(), old.region)) ?? ZERO }))

  const all = hourTotals(slots, byGame, 'allPlayers', 'allServers')
  for (const { old, now } of game) {
    const t = all.get(gameKey(old.appid, old.hour.getTime())) ?? ZERO
    // the new version also rolled up the hour before the first clean one, and more if the old one had stopped earlier
    const clean = excluded !== undefined && old.hour.getTime() >= excluded.getTime() - DAY_MS
    if (!fits(old.players, t.players, now.players, clean)) {
      problems.push(`${old.appid} ${old.hour.toISOString()}: the points give ${now.players} to ${t.players} players, the stored row has ${old.players}`)
    }
  }

  const noFarms = hourTotals(slots, byGame, 'noFarmsPlayers', 'noFarmsServers')
  const text = (t: Totals | undefined): string => (t ? `${t.players} / ${t.servers} / ${t.max}` : 'no data')
  const check = (what: string, got: Totals | undefined, want: Known): void => {
    const ok = matches(got, want)
    console.log(`  ${ok ? 'ok ' : 'BAD'} ${what}: ${text(got)}, expected ${want.join(' / ')}`)
    if (!ok) problems.push(`known number: ${what}`)
  }
  console.log('Known hours, players / servers / most players:')
  for (const c of CHECKS) {
    const [hour, label] = [Date.parse(c.hour), `${c.appid} ${c.hour}`]
    if (c.farms) check(`${label} without farms`, noFarms.get(gameKey(c.appid, hour)), c.farms)
    check(`${label} without farms and copies`, counted.get(gameKey(c.appid, hour)), c.counted)
  }
  const regions = checkRegions(covered, game, region)
  problems.push(...regions.problems)
  console.log(`Regions against their game, players / servers: ${regions.problems.length} hours wrong, ${regions.notes.length} with servers in a region without a row:`)
  for (const n of regions.notes) console.log(`  ${n}`)

  return { end, firstMark, marks: marksToSave(past, own, firstMark), game, region, flags: await pastFlags(game, flagDays), flagDays, problems }
}

// The history of marks joins the marks of the Worker: a span that reaches into one of them ends where that one starts
export function marksToSave(past: Map<number, PastMarks>, own: Array<{ appid: number; ip: string; started_at: Date }>, firstMark: Date): Array<StoredMark & { appid: number }> {
  const next = new Map<string, number>()
  for (const m of own) {
    if (m.started_at < firstMark) continue
    const key = `${m.appid} ${m.ip}`
    next.set(key, Math.min(next.get(key) ?? Infinity, m.started_at.getTime()))
  }
  return [...past].flatMap(([appid, p]) => [...p.spans.values()].map((m) => ({ ...m, appid, until: Math.min(m.until, next.get(`${appid} ${m.ip}`) ?? Infinity) })))
}

// game_anomaly of every flagged day before the end, from the new totals
async function pastFlags(game: Change['game'], flagDays: Date): Promise<FlagRow[]> {
  const [{ first }] = await AppDataSource.query<Array<{ first: Date | null }>>(`SELECT MIN(day)::timestamp AT TIME ZONE 'UTC' AS first FROM anomaly_flags`)
  if (!first) return []
  const flags: FlagRow[] = []
  for (const appid of APPIDS) {
    const hours: GameHour[] = game.filter((g) => g.old.appid === appid).map((g) => ({ hour: g.old.hour, players: g.now.players, samples: g.old.samples }))
    for (let t = first.getTime(); t < flagDays.getTime(); t += DAY_MS) {
      const { flag } = gameSeries(appid, new Date(t), hours)
      if (flag) flags.push({ ...flag, value: { ...flag.value, day: new Date(t).toISOString().slice(0, 10) } })
    }
  }
  return flags
}

async function lock(db: EntityManager): Promise<void> {
  await db.query(`SET LOCAL lock_timeout = '10s'`)
  const [{ ok }] = await db.query<Array<{ ok: boolean }>>('SELECT pg_try_advisory_xact_lock($1) AS ok', [LOCK_STORAGE])
  if (!ok) throw new Error('the hourly rollup or another run is in progress, try again in a few minutes')
}

const rowsUpdated = async (db: EntityManager, sql: string, params: unknown[]): Promise<number> => (await db.query<[unknown, number]>(sql, params))[1]

export async function write(change: Change): Promise<void> {
  const range = [new Date(SERIES_START), change.end]
  await AppDataSource.transaction(async (db) => {
    await lock(db)
    const done = await db.query<unknown[]>('SELECT 1 FROM storage_state WHERE name = $1', [STATE_HISTORY])
    const first = done.length === 0

    for (const [table, rows] of [['game_hourly', change.game], ['region_hourly', change.region]] as const) {
      const region = table === 'region_hourly'
      // the first run saves the old rows; a later one finds them there and must not replace them
      await db.query(`INSERT INTO ${table}_before_farms SELECT * FROM ${table} WHERE appid IN (${APPIDS.join(', ')}) AND hour >= $1 AND hour < $2 ON CONFLICT DO NOTHING`, range)
      const updated = await rowsUpdated(db,
        `UPDATE ${table} t SET players_sum = c.players, servers_sum = c.servers, players_max = c.max
         FROM unnest($1::int[], $2::timestamptz[], $3::int[], $4::bigint[], $5::int[], $6::int[]) AS c (appid, hour, region, players, servers, max)
         WHERE t.appid = c.appid AND t.hour = c.hour ${region ? 'AND t.region = c.region' : ''}`,
        [rows.map((r) => r.old.appid), rows.map((r) => r.old.hour), rows.map((r) => r.old.region),
          rows.map((r) => r.now.players), rows.map((r) => r.now.servers), rows.map((r) => r.now.max)])
      if (updated !== rows.length) throw new Error(`${table}: ${updated} rows updated instead of ${rows.length}`)
    }

    const day = change.flagDays.toISOString().slice(0, 10)
    const oldFlags = `series_type = 'game' AND rule = 'game_anomaly' AND series_id IN (${APPIDS.join(', ')}) AND day < $1`
    if (first) await db.query(`UPDATE anomaly_flags SET series_id = -series_id WHERE ${oldFlags}`, [day])
    else await db.query(`DELETE FROM anomaly_flags WHERE ${oldFlags}`, [day])
    for (const { id, value: { day: flagDay, ...value }, reason } of change.flags) {
      await db.query(
        `INSERT INTO anomaly_flags (series_type, series_id, day, rule, cls, value, reason) VALUES ('game', $1, $2, 'game_anomaly', 'info', $3, $4)`,
        [id, flagDay, JSON.stringify(value), reason],
      )
    }

    await db.query(
      `INSERT INTO farm_marks (appid, ip, started_at, until, reason, slots, servers_sum, players_sum, players_max)
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS m (appid int, ip text, started_at timestamptz, until timestamptz, reason text,
                                                        slots int, servers int, players bigint, "playersMax" int)
       ON CONFLICT DO NOTHING`,
      [JSON.stringify(change.marks.map((m) => ({ ...m, started_at: new Date(m.start), until: new Date(m.until) })))],
    )
    await db.query('INSERT INTO storage_state (name, done_until) VALUES ($1, $2), ($3, $4) ON CONFLICT (name) DO NOTHING',
      [STATE_HISTORY, change.firstMark, STATE_END, change.end])
    if (first && isLate(change.end)) throw new Error(`not written: ${LATE}`) // a new hour began since the checks
  })
}

async function undo(): Promise<void> {
  const states = await readStates()
  const [firstMark, end] = [states.get(STATE_HISTORY), states.get(STATE_END)]
  if (!firstMark || !end) throw new Error('nothing to undo: the history was not changed')
  await AppDataSource.transaction(async (db) => {
    await lock(db)
    for (const table of ['game_hourly', 'region_hourly']) {
      const updated = await rowsUpdated(db,
        `UPDATE ${table} t SET players_sum = b.players_sum, servers_sum = b.servers_sum, players_max = b.players_max, samples = b.samples
         FROM ${table}_before_farms b WHERE t.appid = b.appid AND t.hour = b.hour ${table === 'region_hourly' ? 'AND t.region = b.region' : ''}`, [])
      const deleted = await rowsUpdated(db, `DELETE FROM ${table}_before_farms`, [])
      if (updated !== deleted) throw new Error(`${table}: ${updated} rows put back instead of ${deleted}`)
      console.log(`${table}: ${updated} rows put back`)
    }
    await db.query(
      `DELETE FROM anomaly_flags WHERE series_type = 'game' AND rule = 'game_anomaly' AND series_id IN (${APPIDS.join(', ')}) AND day < $1`,
      [startOfDay(end).toISOString().slice(0, 10)],
    )
    const flags = await rowsUpdated(db, `UPDATE anomaly_flags SET series_id = -series_id WHERE series_type = 'game' AND series_id < 0`, [])
    console.log(`anomaly_flags: ${flags} rows put back`)

    // a mark of the past that the Worker has extended since holds a trigger of its own: that part stays
    const own = new Date(firstMark.getTime() + FARM.keepMs)
    const gone = await rowsUpdated(db, 'DELETE FROM farm_marks WHERE started_at < $1 AND until < $2', [firstMark, own])
    const cut = await rowsUpdated(db, 'UPDATE farm_marks SET started_at = $1 WHERE started_at < $1', [firstMark])
    console.log(`farm_marks: ${gone} marks of the past deleted, ${cut} extended by the Worker cut to its part`)
    await db.query('DELETE FROM storage_state WHERE name IN ($1, $2)', [STATE_HISTORY, STATE_END])
  })
}

function report(change: Change): void {
  console.log(`\nHours from ${new Date(SERIES_START).toISOString()} to ${change.end.toISOString()}, marks of the Worker from ${change.firstMark.toISOString()}`)
  for (const { appid, name } of GAMES) {
    const rows = change.game.filter((r) => r.old.appid === appid)
    const mean = (of: (r: Change['game'][number]) => number): number => Math.round(rows.reduce((n, r) => n + of(r), 0) / rows.reduce((n, r) => n + r.old.samples, 0))
    const flags = change.flags.filter((f) => f.id === appid)
    console.log(`${name}: ${rows.length} hours, ${rows.filter((r) => r.old.saved).length} already saved; `
      + `players ${mean((r) => r.old.players)} -> ${mean((r) => r.now.players)}, servers ${mean((r) => r.old.servers)} -> ${mean((r) => r.now.servers)} per collection; `
      + `${change.region.filter((r) => r.old.appid === appid).length} region rows; ${change.marks.filter((m) => m.appid === appid).length} marks; `
      + `game anomalies on ${flags.length} day(s): ${flags.map((f) => f.value.day).join(', ') || 'none'}`)
  }
}

export async function run(args: string[]): Promise<void> {
  const known = ['--write', '--undo']
  if (args.length > 1 || args.some((a) => !known.includes(a))) throw new Error(`usage: excludeFarmsFromHistory.js [${known.join(' | ')}]`)
  if (args[0] === '--undo') return undo()

  const change = await calculate()
  report(change)
  for (const p of change.problems.slice(0, 20)) console.log(`PROBLEM: ${p}`)
  if (change.problems.length > 20) console.log(`... and ${change.problems.length - 20} more`)
  if (args[0] !== '--write') return console.log('\nNothing was written. Run with --write to save.')
  if (change.problems.length > 0) throw new Error('not written: see the problems above')
  await write(change)
  console.log('\nWritten. Run with --undo to put the old rows back.')
}

if (require.main === module) {
  AppDataSource.initialize()
    .then(() => run(process.argv.slice(2)))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
    .finally(() => (AppDataSource.isInitialized ? AppDataSource.destroy() : undefined))
}
