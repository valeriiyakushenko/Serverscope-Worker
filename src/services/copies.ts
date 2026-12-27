// Some networks list one real server under many addresses with the same name. Such a name counts once, in the totals of
// a collection and in the ratings. Kept free of DB imports so it can be tested against the reference; the hourly rollup
// has the same rule in SQL (countedPointsSql in storageService.ts).

const isCopy = (name: string, networks: string[]): boolean => networks.some((part) => name.includes(part))

function byName<T extends { name: string }>(servers: T[], networks: string[]): { own: T[]; groups: T[][] } {
  const own: T[] = []
  const groups = new Map<string, T[]>()
  for (const s of servers) {
    if (!isCopy(s.name, networks)) own.push(s)
    else if (groups.has(s.name)) groups.get(s.name)!.push(s)
    else groups.set(s.name, [s])
  }
  return { own, groups: [...groups.values()] }
}

// The servers that enter the totals of one collection: of the rows with one name, the middle one by players (the lower
// of two), so that it brings its own players, map and region. Farm addresses must be left out before
export function countedOnce<T extends { name: string; players: number; ip: string; queryPort: number }>(servers: T[], networks: string[]): T[] {
  const { own, groups } = byName(servers, networks)
  const order = (a: T, b: T): number => a.players - b.players || (a.ip < b.ip ? -1 : a.ip > b.ip ? 1 : 0) || a.queryPort - b.queryPort
  return [...own, ...groups.map((rows) => rows.sort(order)[Math.floor((rows.length + 1) / 2) - 1])]
}

// The servers to rank: of the servers with one name, the smallest id. Farm addresses must be left out before
export function rankedOnce<T extends { name: string; serverId: number }>(servers: T[], networks: string[]): T[] {
  const { own, groups } = byName(servers, networks)
  return [...own, ...groups.map((rows) => rows.reduce((min, s) => (s.serverId < min.serverId ? s : min)))]
}
