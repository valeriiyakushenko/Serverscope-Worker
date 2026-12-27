import { DataSource } from 'typeorm'

import { Server } from '../entities/Server'
import { OnlineRecord } from '../entities/OnlineRecord'
import { ServerRanking } from '../entities/ServerRanking'
import { Game } from '../entities/Game'
import { Baseline1794960000000 } from '../migrations/1794960000000-Baseline'
import { TieredStorage1794963600000 } from '../migrations/1794963600000-TieredStorage'
import { RankingsV21796774400000 } from '../migrations/1796774400000-RankingsV2'
import { Forecasts1796860800000 } from '../migrations/1796860800000-Forecasts'
import { AnomalyFlags1797206400000 } from '../migrations/1797206400000-AnomalyFlags'
import { MapRegionHourly1797292800000 } from '../migrations/1797292800000-MapRegionHourly'
import { Events1797379200000 } from '../migrations/1797379200000-Events'
import { RawMaxPlayers1797465600000 } from '../migrations/1797465600000-RawMaxPlayers'
import { FastGrowing1797552000000 } from '../migrations/1797552000000-FastGrowing'
import { Farms1798329600000 } from '../migrations/1798329600000-Farms'

export const AppDataSource = new DataSource({
  type: 'postgres',
  host: process.env.DB_HOST ?? 'localhost',
  port: parseInt(process.env.DB_PORT ?? '5432', 10),
  username: process.env.DB_USERNAME,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  connectTimeoutMS: 30_000, // by default a host that does not answer is waited for without a limit
  entities: [Server, OnlineRecord, ServerRanking, Game],
  // the schema changes only through src/migrations: an edited entity file never alters a table on its own
  synchronize: false,
  migrations: [Baseline1794960000000, TieredStorage1794963600000, RankingsV21796774400000, Forecasts1796860800000, AnomalyFlags1797206400000, MapRegionHourly1797292800000, Events1797379200000, RawMaxPlayers1797465600000, FastGrowing1797552000000, Farms1798329600000],
  migrationsTableName: 'worker_migrations', // "migrations" in this database belongs to the API
  logging: process.env.NODE_ENV === 'development',
})
