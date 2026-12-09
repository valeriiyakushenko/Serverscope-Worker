import { MigrationInterface, QueryRunner } from 'typeorm'

// Daily rating v2, computed next to server_rankings (v1) so the two can be compared on the same days.
// A new table only: nothing existing is altered. No foreign key, like the other tables of the tiered storage.
export class RankingsV21796774400000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE server_rankings_v2 (
        server_id     integer       NOT NULL,
        calculated_at timestamptz   NOT NULL,
        appid         integer       NOT NULL,
        level         numeric(10,4) NOT NULL,
        uptime        numeric(6,4)  NOT NULL,
        level_norm    numeric(12,6) NOT NULL,
        penalty       numeric(3,2)  NOT NULL,
        score         numeric(12,6) NOT NULL,
        rank          integer       NOT NULL,
        PRIMARY KEY (server_id, calculated_at)
      )
    `)
    await queryRunner.query(
      `CREATE INDEX server_rankings_v2_appid_calculated_at_rank ON server_rankings_v2 (appid, calculated_at, rank)`,
    )
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE server_rankings_v2`)
  }
}
