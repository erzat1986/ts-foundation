-- Same plan/source version can have multiple durable historical intents; keep lookup fast without deleting or rejecting history.
DROP INDEX IF EXISTS foundation.tenant_move_command_plan_version_uq;
CREATE INDEX IF NOT EXISTS tenant_move_command_plan_version_idx
  ON foundation.tenant_move_command(plan_hash,source_version);
