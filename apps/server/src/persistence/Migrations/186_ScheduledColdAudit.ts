import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Dual-idempotent migration for cold-audit scheduled tasks:
 * 1. Adds `cold_audit_thread_id` and its unique partial index if not already present (for fresh
 *    databases and clean upstream v0.1.18 upgrades).
 * 2. Idempotently ensures upstream migration 165's `ProviderTurnUsageIndex` exists for databases
 *    that previously executed fork migration `165_ScheduledColdAudit` before renumbering to 186,
 *    and reconciles the recorded migration 165 name to `ProviderTurnUsageIndex`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
  if (!columns.some((column) => column.name === "cold_audit_thread_id")) {
    yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN cold_audit_thread_id TEXT`;
  }
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS scheduled_cold_audit_owner
    ON scheduled_tasks(thread_id)
    WHERE cold_audit_thread_id IS NOT NULL AND enabled = 1
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_usage_idx
    ON orchestration_v2_projection_provider_turns(
      provider_thread_id,
      (CASE
        WHEN lower(json_extract(payload_json, '$.tokenUsage.updatedAt')) = 'now' THEN NULL
        ELSE julianday(json_extract(payload_json, '$.tokenUsage.updatedAt'))
      END) DESC,
      ordinal
    )
    WHERE json_extract(payload_json, '$.tokenUsage') IS NOT NULL
  `;
  yield* sql`
    UPDATE effect_sql_migrations
    SET name = 'ProviderTurnUsageIndex'
    WHERE migration_id = 165 AND name = 'ScheduledColdAudit'
  `;
});
