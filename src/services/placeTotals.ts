// Online of one collection summed by map or by region, kept free of DB imports so it can be tested.

export interface PlacePoint {
  appid: number
  map: string
  region: number
  players: number
}

export interface PlaceTotal<T> {
  appid: number
  place: T
  players: number
  servers: number
}

export function placeTotals<K extends 'map' | 'region'>(points: PlacePoint[], by: K): PlaceTotal<PlacePoint[K]>[] {
  const totals = new Map<string, PlaceTotal<PlacePoint[K]>>()
  for (const p of points) {
    const key = `${p.appid}:${p[by]}`
    const total = totals.get(key) ?? { appid: p.appid, place: p[by], players: 0, servers: 0 }
    total.players += p.players
    total.servers++
    totals.set(key, total)
  }
  return [...totals.values()]
}
