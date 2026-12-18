import { MigrationInterface, QueryRunner } from 'typeorm'

// Fast growing servers of every game, one list per UTC day. A new table only, no foreign key.
// All games of a day are written together, so the current lists are the rows with the latest calculated_at of the whole
// table; a game without rows there has no growing servers that day.
export class FastGrowing1797552000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE fast_growing_servers (
        calculated_at timestamptz   NOT NULL,
        appid         integer       NOT NULL,
        rank          integer       NOT NULL,
        server_id     integer       NOT NULL,
        level         numeric(10,4) NOT NULL,
        base          numeric(10,4) NOT NULL,
        growth        numeric(10,4) NOT NULL,
        PRIMARY KEY (calculated_at, appid, rank)
      )
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE fast_growing_servers`)
  }
}
