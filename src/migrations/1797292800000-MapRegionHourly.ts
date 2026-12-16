import { MigrationInterface, QueryRunner } from 'typeorm'

// Hourly online by map and by region, and a trigram index for the search by server name.
// The points have no map and servers keeps only the current one, so these rows are written at every collection and
// cannot be rebuilt later: the history starts with this migration.
//
// samples = collections of the hour in which the map (region) had players (1..4). The collections of a game in an hour
// are MAX(samples) over its regions; the average online is players_sum / that number, and a collection without the map
// counts as 0 players. No rows of the game in an hour = it was not collected: no data, not 0.
export class MapRegionHourly1797292800000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // about 5 000 maps an hour over all games: kept 90 days like online_hourly, one partition per month,
    // created and dropped by the storage code
    await queryRunner.query(`
      CREATE TABLE map_hourly (
        hour        timestamptz NOT NULL,
        appid       integer     NOT NULL,
        players_sum integer     NOT NULL,
        servers_sum integer     NOT NULL,
        players_max integer     NOT NULL,
        samples     smallint    NOT NULL,
        map         text        NOT NULL,
        PRIMARY KEY (appid, hour, map)
      ) PARTITION BY RANGE (hour)
    `)

    // about 40 rows an hour over all games: kept forever like game_hourly
    await queryRunner.query(`
      CREATE TABLE region_hourly (
        hour        timestamptz NOT NULL,
        appid       integer     NOT NULL,
        region      integer     NOT NULL,
        players_sum integer     NOT NULL,
        servers_sum integer     NOT NULL,
        players_max integer     NOT NULL,
        samples     smallint    NOT NULL,
        PRIMARY KEY (appid, hour, region)
      )
    `)

    // ILIKE '%text%' from 3 characters. Not CONCURRENTLY: that cannot run in a transaction, and the lock stops only
    // writes to servers, which come from this process alone; migrations run before its first collection
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`)
    await queryRunner.query(`CREATE INDEX idx_servers_name_trgm ON servers USING gin (name gin_trgm_ops)`)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX idx_servers_name_trgm`)
    await queryRunner.query(`DROP EXTENSION pg_trgm`)
    await queryRunner.query(`DROP TABLE region_hourly`)
    await queryRunner.query(`DROP TABLE map_hourly`)
  }
}
