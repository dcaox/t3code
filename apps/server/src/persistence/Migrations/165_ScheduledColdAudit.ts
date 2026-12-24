import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN cold_audit_thread_id TEXT`;
  yield* sql`CREATE UNIQUE INDEX scheduled_cold_audit_owner ON scheduled_tasks(thread_id)
    WHERE cold_audit_thread_id IS NOT NULL AND enabled = 1`;
});
