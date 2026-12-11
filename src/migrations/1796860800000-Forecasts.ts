import { MigrationInterface, QueryRunner } from 'typeorm'

// Online forecasts (K2.1, K2.2): one row per series, model and forecast time, the hourly values as an array.
// 168 values in one row instead of 168 rows: about 6 000 rows a day instead of a million.
// A new table only: nothing existing is altered. No foreign key, like the other tables of the tiered storage.
export class Forecasts1796860800000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // series_id = appid for a game, servers.id for a server; made_at = start of the first forecast hour;
    // players[k] = forecast for made_at + (k - 1) hours; alpha, beta, gamma only for Holt-Winters
    await queryRunner.query(`
      CREATE TABLE forecasts (
        series_type text        NOT NULL CHECK (series_type IN ('game', 'server')),
        series_id   integer     NOT NULL,
        model       text        NOT NULL,
        made_at     timestamptz NOT NULL,
        alpha       real,
        beta        real,
        gamma       real,
        players     real[]      NOT NULL,
        PRIMARY KEY (series_type, series_id, model, made_at)
      )
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE forecasts`)
  }
}
