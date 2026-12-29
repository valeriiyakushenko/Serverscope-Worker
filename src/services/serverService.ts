import { AppDataSource } from '../config/database'
import { Server } from '../entities/Server'
import { STEAM_API_LIMIT, SteamServer } from '../api/steamClient'
import { logger } from '../logger'
import type { GameConfig } from '../config/games'
import { COPY_NETWORKS } from '../config/copyNetworks'
import { countedOnce } from './copies'
import type { SlotFarms } from './farmService'
import { ServerPoint, addPlaces, writePoints } from './storageService'
import { readTopServers, saveEvents } from './eventService'
import { isCutShort, statusEvents } from './events'

const CHUNK_SIZE = 500
const SIZES_KEPT_MS = 65 * 60_000 // the last 4 collections: a game's turn in the slot moves by a minute or two

// sizes of the last answers by appid; in memory, so the first collection after a start has nothing to compare with
const recentSizes = new Map<number, Array<{ at: number; size: number }>>()

interface ParsedServer {
  ip: string
  queryPort: number
  gamePort: number
  steamid: string
  name: string
  appid: number
  version: string
  map: string
  isSecure: boolean
  isDedicated: boolean
  os: string
  region: number
  gametypeRaw: string
  gametypeTags: string[]
  updatedAt: Date
  lastSeenAt: Date
  players: number
  bots: number
  maxPlayers: number
}

function parseServer(s: SteamServer, now: Date): ParsedServer | null {
  const colonIdx = s.addr.lastIndexOf(':')
  if (colonIdx === -1) return null

  const ip = s.addr.substring(0, colonIdx)
  const queryPort = parseInt(s.addr.substring(colonIdx + 1), 10)

  if (!ip || isNaN(queryPort)) return null

  return {
    ip,
    queryPort,
    gamePort: s.gameport,
    steamid: s.steamid,
    name: s.name ?? '',
    appid: s.appid,
    version: s.version ?? '',
    map: s.map ?? '',
    isSecure: s.secure ?? false,
    isDedicated: s.dedicated ?? false,
    os: s.os ?? '',
    region: s.region ?? 255,
    gametypeRaw: s.gametype ?? '',
    gametypeTags: s.gametype ? s.gametype.split(',') : [],
    updatedAt: now,
    lastSeenAt: now,
    players: s.players,
    bots: s.bots ?? 0,
    maxPlayers: s.max_players,
  }
}

const isLinkLocal = (ip: string): boolean => ip.startsWith('169.254.')

async function upsertServers(parsed: ParsedServer[]): Promise<void> {
  const serverRepo = AppDataSource.getRepository(Server)

  for (let i = 0; i < parsed.length; i += CHUNK_SIZE) {
    const chunk = parsed.slice(i, i + CHUNK_SIZE)
    const entities = chunk.map(({ ...server }) => ({ ...server, isOnline: true }))

    await serverRepo.upsert(entities, {
      conflictPaths: ['ip', 'queryPort'],
      skipUpdateIfNoValuesChanged: false,
    })

    logger.info(`Upserted servers: ${Math.min(i + CHUNK_SIZE, parsed.length)}/${parsed.length}`)
  }
}

// Copies the collection just saved by upsertServers: its servers are the ones last seen at this very moment. There is no
// index on last_seen_at, so appid keeps the search within one game
async function insertStats(appid: number, now: Date): Promise<ServerPoint[]> {
  const points: ServerPoint[] = await AppDataSource.query(
    `INSERT INTO online_records (server_id, players, bots, max_players, recorded_at)
     SELECT id, players, bots, max_players, last_seen_at FROM servers WHERE appid = $1 AND last_seen_at = $2
     RETURNING server_id AS "serverId", players, bots, max_players AS "maxPlayers"`,
    [appid, now],
  )
  logger.info(`Inserted ${points.length} stats records`)
  return points
}

// Online = present in the last successful Steam response for its game; empty and stopped servers are not told apart
async function markMissingOffline(appid: number, now: Date): Promise<void> {
  const [, marked]: [unknown, number] = await AppDataSource.query(
    `UPDATE servers SET is_online = false, players = 0, bots = 0
     WHERE appid = $1 AND last_seen_at < $2 AND is_online`,
    [appid, now],
  )
  logger.info(`Marked ${marked} missing servers offline`)
}

// A failed request never reaches here (throws in collectGame); an empty response returns below without marking.
// fetched = the request did not reach the limit; farms = undefined for a game without them.
// Points are saved for every server but those of `dropFarms` and `skipLinkLocal`. The totals (games, maps, regions) take
// only the servers that count: saved, not on a marked address, and one per name of a copy network
export async function processServers(steamServers: SteamServer[], game: GameConfig, fetched: boolean, farms?: SlotFarms): Promise<void> {
  const { appid } = game
  if (!steamServers.length) {
    logger.info('No servers in API response, skipping processing')
    return
  }

  const now = new Date()
  const all = steamServers
    .map((s) => parseServer(s, now))
    .filter((s): s is ParsedServer => s !== null)
  const taken = (list: ParsedServer[]): ParsedServer[] => (game.skipLinkLocal ? list.filter((s) => !isLinkLocal(s.ip)) : list)
  const notFarms = farms ? all.filter((s) => !farms.marked.has(s.ip)) : all
  const real = taken(notFarms)
  const listed = game.dropFarms ? notFarms : all
  const parsed = taken(listed)

  logger.info(`Parsed ${all.length}/${steamServers.length} valid servers`
    + (game.dropFarms ? `, ${all.length - listed.length} on marked addresses not saved` : '')
    + (game.skipLinkLocal ? `, ${listed.length - parsed.length} on 169.254.* addresses not saved` : ''))

  const recent = (recentSizes.get(appid) ?? []).filter((r) => r.at > now.getTime() - SIZES_KEPT_MS)
  recentSizes.set(appid, [...recent, { at: now.getTime(), size: listed.length }])
  // sizes include the 169.254.* servers that are not saved: they are a part of the answer.
  // complete = the list is the whole set of non-empty servers, so a server missing from it is offline
  const complete = fetched && !isCutShort(listed.length, recent.map((r) => r.size))
  const top = await readTopServers(appid)

  await upsertServers(parsed)
  await writePoints(await insertStats(appid, now), now)
  // without the earlier marks a farm would pass for players: this collection is left out of the totals, which reads as
  // no data. The hourly totals of the game are made later from the points and the saved marks
  const totals = farms?.complete !== false
  const counted = new Set(game.copiesOnce ? countedOnce(real, COPY_NETWORKS) : real)
  // by the place in the list: a part with a typo removes nothing
  if (game.copiesOnce) {
    if (COPY_NETWORKS.length === 0) logger.warn(`[${game.name}] COPY_NETWORKS is empty: every copy of a server is counted`)
    const byPart = COPY_NETWORKS.map((part, i) => `#${i + 1}: ${real.filter((s) => s.name.includes(part) && !counted.has(s)).length}`)
    logger.info(`[${game.name}] ${real.length - counted.size} copies left out of the totals${byPart.length > 0 ? ` (COPY_NETWORKS ${byPart.join(', ')})` : ''}`)
  }
  if (totals) await addPlaces(all.map((s) => ({ ...s, counted: counted.has(s) })), now)
  else logger.error(`[${game.name}] Farm marks are not known, totals of this collection are skipped`)

  if (complete) {
    await markMissingOffline(appid, now)
  } else {
    logger.warn(`Server list may be incomplete (${fetched ? 'far fewer servers than in the last hour' : `${STEAM_API_LIMIT} limit`}), not marking missing servers offline`)
  }

  const watched = farms ? top.filter((s) => !farms.marked.has(s.address.slice(0, s.address.lastIndexOf(':')))) : top
  await saveEvents(statusEvents(appid, watched, new Map(parsed.map((s) => [`${s.ip}:${s.queryPort}`, s.players])), complete))

  if (totals) await updateGameStats(appid, [...counted], now)
}

// online servers = servers in this response (\empty\1: at least one player); the servers table keeps every server ever seen
async function updateGameStats(appid: number, servers: ParsedServer[], now: Date): Promise<void> {
  await AppDataSource.query(
    `UPDATE games SET players = $1, servers = $2, updated_at = $3 WHERE appid = $4`,
    [servers.reduce((sum, s) => sum + s.players, 0), servers.length, now, appid],
  )
}
