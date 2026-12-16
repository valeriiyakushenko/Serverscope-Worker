import { MigrationInterface, QueryRunner } from 'typeorm'

// What happened to a server, for the webhooks of the API: it reads the rows in the order of id and never writes here.
// Kept 7 days at about 7 000 rows a day, so no index besides the key.
export class Events1797379200000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE events (
        id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        type       text        NOT NULL CHECK (type IN ('server.offline', 'server.online', 'ranking.top_entered', 'anomaly.detected')),
        server_id  integer     NOT NULL,
        appid      integer     NOT NULL,
        payload    jsonb       NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE events`)
  }
}
