// Limits of the farm rule that depend on the game; the common ones are in services/farms.ts
export interface FarmLimits {
  maxPlayers: number // no server of the game can hold more
  manyServers: number // so many servers on one IP make it a farm at once
}

export interface GameConfig {
  appid: number
  name: string
  // Steam filter appended to every request of this game, e.g. '\\dedicated\\1'
  baseFilter?: string
  // do not save servers on 169.254.* addresses: such an address lives for less than a day, then the same server comes back
  // under a new one and its history starts again
  skipLinkLocal?: boolean
  // split any request that hits the 10k limit by region, then map, then gametype tag, until the list is complete
  splitOnLimit?: boolean
  // the game has farms: addresses whose servers report invented players. They are left out of every total and rating
  farmLimits?: FarmLimits
  // do not save the servers of marked addresses: a farm of this game can bring over 100 000 of them
  dropFarms?: boolean
  // leave the addresses of farms out of the request itself, so that they do not push real servers out of the answer.
  // Works together with splitOnLimit, farmLimits and dropFarms
  excludeFarms?: boolean
  // the names of COPY_NETWORKS count once in this game
  copiesOnce?: boolean
  // false switches off the list of fast growing servers of this game
  fastGrowing?: boolean
  // forecasts of the game and its servers use only the hours from this one on: before it the totals were counted in another
  // way. A whole hour. Without it the series starts at SERIES_START of services/forecastService.ts
  forecastStart?: number
}

export const TRACKED_GAMES: GameConfig[] = [
  { appid: 221100, name: 'DayZ' },
  { appid: 252490, name: 'Rust', fastGrowing: true },
  { appid: 107410, name: 'Arma 3' },
  { appid: 304930, name: 'Unturned' },
  { appid: 892970, name: 'Valheim' },
  { appid: 1203620, name: 'Enshrouded' },
  { appid: 251570, name: '7 Days to Die' },
  { appid: 686810, name: 'Hell Let Loose' },
  { appid: 2646460, name: 'Soulmask' },
  { appid: 1604030, name: 'V Rising' },
  { appid: 346110, name: 'ARK: Survival Evolved' },
  { appid: 4000, name: 'Garry\'s Mod' },
  {
    appid: 10, name: 'Counter-Strike 1.6', baseFilter: '\\version_match\\1.1.2.7/Stdio', skipLinkLocal: true, splitOnLimit: true,
    excludeFarms: true, dropFarms: true, farmLimits: { maxPlayers: 32, manyServers: 20 }, fastGrowing: false,
  },
  { appid: 240, name: 'Counter-Strike: Source', splitOnLimit: true, dropFarms: true, farmLimits: { maxPlayers: 65, manyServers: 20 } },
  { appid: 440, name: 'Team Fortress 2' },
  { appid: 730, name: 'Counter-Strike 2', baseFilter: '\\nor\\1\\gametype\\hidden', splitOnLimit: true, farmLimits: { maxPlayers: 65, manyServers: 100 }, copiesOnce: true, fastGrowing: false, forecastStart: Date.parse('2026-12-30T00:00:00Z') },
]
