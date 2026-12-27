// Online of one collection summed by map or by region, kept free of DB imports so it can be tested.

export interface PlacePoint {
  appid: number
  map: string
  region: number
  players: number
  counted?: boolean // false = a farm or a copy: its place was collected, but the server brings nothing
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
    totals.set(key, total)
    if (p.counted === false) continue
    total.players += p.players
    total.servers++
  }
  return [...totals.values()]
}
