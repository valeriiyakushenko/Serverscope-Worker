import axios from 'axios'

import { logger } from '../logger'

export interface SteamServer {
  addr: string
  gameport: number
  steamid: string
  name: string
  appid: number
  gamedir: string
  version: string
  product: string
  region: number
  players: number
  max_players: number
  bots: number
  map?: string // some answers come without it
  secure: boolean
  dedicated: boolean
  os: string
  gametype: string
}

interface SteamApiResponse {
  response: {
    servers?: SteamServer[]
  }
}

const STEAM_API_URL = 'https://api.steampowered.com/IGameServersService/GetServerList/v1/'

export const STEAM_API_LIMIT = 10_000

// a filter that leaves farms out is up to 8 KB long, almost all of it addresses
const LOGGED_FILTER = 300
const shortFilter = (f: string): string => (f.length > LOGGED_FILTER ? `${f.slice(0, LOGGED_FILTER)}… ${f.length} characters` : f)

export async function fetchSteamServers(appid: number, extraFilter = ''): Promise<SteamServer[]> {
  const apiKey = process.env.STEAM_API_KEY
  if (!apiKey) {
    throw new Error('STEAM_API_KEY is not set in environment variables')
  }

  const filter = `\\appid\\${appid}${extraFilter}\\empty\\1`
  const params = new URLSearchParams({
    key: apiKey,
    filter,
    limit: String(STEAM_API_LIMIT),
  })

  logger.info(`[appid:${appid}] Fetching servers (filter: ${shortFilter(filter)})...`)

  const response = await axios.get<SteamApiResponse>(
    `${STEAM_API_URL}?${params}`,
    { timeout: 60_000 },
  )

  const servers = response.data?.response?.servers ?? []
  logger.info(`[appid:${appid}] Fetched ${servers.length} servers`)

  // everything after this adds players up: one missing number would make a whole sum NaN, which the database refuses
  let unknown = 0
  for (const s of servers) {
    if (Number.isInteger(s.players) && s.players >= 0) continue
    s.players = 0
    unknown++
  }
  if (unknown > 0) logger.warn(`[appid:${appid}] ${unknown} server(s) without a valid number of players, counted as 0`)

  return servers
}
