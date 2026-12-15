import { MigrationInterface, QueryRunner } from 'typeorm'

// Anomaly flags: one row per series, UTC day and rule that fired that day; sofia/block2-spec.md, 3.7.
// series_type 'game' holds game_anomaly with series_id = appid, like forecasts. A new table only, no foreign key.
// A rule is active for a server when it fired on enough days of the last 7 (hard ≥ 2, soft ≥ 3): read time, not stored.
export class AnomalyFlags1797206400000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // value = the numbers behind the reason; reason = ready text for the site
    await queryRunner.query(`
      CREATE TABLE anomaly_flags (
        series_type text    NOT NULL CHECK (series_type IN ('server', 'game')),
        series_id   integer NOT NULL,
        day         date    NOT NULL,
        rule        text    NOT NULL CHECK (rule IN ('cap', 'flat', 'bots', 'spike_up', 'drop', 'game_anomaly')),
        cls         text    NOT NULL CHECK (cls IN ('hard', 'soft', 'info')),
        value       jsonb   NOT NULL,
        reason      text    NOT NULL,
        PRIMARY KEY (series_type, series_id, day, rule)
      )
    `)
    // readers take the last 7 days of every server at once
    await queryRunner.query(`CREATE INDEX idx_anomaly_flags_day ON anomaly_flags (day)`)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE anomaly_flags`)
  }
}
