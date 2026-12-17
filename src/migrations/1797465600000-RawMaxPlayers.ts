import { MigrationInterface, QueryRunner } from 'typeorm'

// The player limit of the same Steam answer as the players: the anomaly rules compare the two point by point.
export class RawMaxPlayers1797465600000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE online_raw ADD COLUMN max_players smallint`)

    // Points of the days not flagged yet need their limit: without it the rules take every server for one with no limit.
    // Days already flagged are not read again, so they are not rewritten. The bound is a parameter, not a subquery:
    // the planner has to see how small a part of online_records it is.
    const [{ since }] = await queryRunner.query(
      `SELECT GREATEST(MIN(recorded_at), (SELECT done_until FROM storage_state WHERE name = 'flags')) AS since FROM online_raw`,
    )
    if (since === null) return
    await queryRunner.query(
      `UPDATE online_raw r SET max_players = LEAST(o.max_players, 32767)
       FROM online_records o
       WHERE o.server_id = r.server_id AND o.recorded_at = r.recorded_at AND o.recorded_at >= $1 AND r.recorded_at >= $1`,
      [since],
    )
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE online_raw DROP COLUMN max_players`)
  }
}
