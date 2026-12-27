import { MigrationInterface, QueryRunner } from 'typeorm'

// Farm addresses: IPs of a game whose servers report invented players. Only new tables and nullable columns, so the
// previous version of the code works with this schema.
export class Farms1798329600000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // One row = one span of time [started_at, until) in which the address is a farm; kept forever.
    // reason and the numbers belong to the latest trigger: one collection (slots = 1) or a whole UTC day.
    // Servers of the address = servers_sum / slots, players per server = players_sum / servers_sum
    await queryRunner.query(`
      CREATE TABLE farm_marks (
        appid       integer     NOT NULL,
        ip          text        NOT NULL,
        started_at  timestamptz NOT NULL,
        until       timestamptz NOT NULL,
        reason      text        NOT NULL,
        slots       integer     NOT NULL,
        servers_sum integer     NOT NULL,
        players_sum bigint      NOT NULL,
        players_max integer,    -- the most players on one server; NULL when a day fired
        PRIMARY KEY (appid, ip, started_at)
      )
    `)

    // sums of the UTC days that are not over yet; the rows of a day are deleted when it is checked
    await queryRunner.query(`
      CREATE TABLE farm_days (
        appid       integer NOT NULL,
        ip          text    NOT NULL,
        day         date    NOT NULL,
        slots       integer NOT NULL,
        servers_sum integer NOT NULL,
        players_sum bigint  NOT NULL,
        PRIMARY KEY (appid, ip, day)
      )
    `)

    // rows as they were before farms are taken out of the history; a script fills them
    await queryRunner.query(`CREATE TABLE game_hourly_before_farms (LIKE game_hourly INCLUDING ALL)`)
    await queryRunner.query(`CREATE TABLE region_hourly_before_farms (LIKE region_hourly INCLUDING ALL)`)

    // Servers and players of the marked addresses in the last collection; NULL = not counted for this game.
    // Last, because it stops reads of games until the commit. If a long reader such as a backup holds the table, give up:
    // waiting would hold back every read of games and the first collection
    await queryRunner.query(`SET LOCAL lock_timeout = '10s'`)
    await queryRunner.query(`ALTER TABLE games ADD COLUMN farm_servers integer, ADD COLUMN farm_players integer`)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE games DROP COLUMN farm_servers, DROP COLUMN farm_players`)
    await queryRunner.query(`DROP TABLE region_hourly_before_farms`)
    await queryRunner.query(`DROP TABLE game_hourly_before_farms`)
    await queryRunner.query(`DROP TABLE farm_days`)
    await queryRunner.query(`DROP TABLE farm_marks`)
  }
}
