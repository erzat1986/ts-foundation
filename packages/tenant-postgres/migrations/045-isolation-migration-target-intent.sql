BEGIN;

ALTER TABLE foundation.isolation_migration
  ADD COLUMN request_id text,
  ADD COLUMN source_isolation_mode text,
  ADD COLUMN target_isolation_mode text,
  ADD COLUMN expected_tenant_version bigint;

-- Protect concurrent inserts during the separately committed historical backfill.
ALTER TABLE foundation.isolation_migration
  ALTER COLUMN request_id SET DEFAULT gen_random_uuid()::text;

ALTER TABLE foundation.isolation_migration
  ADD CONSTRAINT isolation_migration_target_intent_check CHECK (
    (source_isolation_mode IS NULL AND target_isolation_mode IS NULL AND expected_tenant_version IS NULL)
    OR (source_isolation_mode IN ('SHARED','DEDICATED') AND target_isolation_mode IN ('SHARED','DEDICATED')
      AND expected_tenant_version BETWEEN 1 AND 9007199254740991)
  );

CREATE OR REPLACE FUNCTION foundation.guard_isolation_migration_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.tenant_id,NEW.idempotency_key,NEW.payload_hash,NEW.authorized_subject_id,
         NEW.route_snapshots,NEW.dataset_ids,NEW.created_at,NEW.request_id,NEW.source_isolation_mode,NEW.target_isolation_mode,NEW.expected_tenant_version)
     IS DISTINCT FROM ROW(OLD.id,OLD.tenant_id,OLD.idempotency_key,OLD.payload_hash,OLD.authorized_subject_id,
                         OLD.route_snapshots,OLD.dataset_ids,OLD.created_at,OLD.request_id,OLD.source_isolation_mode,OLD.target_isolation_mode,OLD.expected_tenant_version) THEN
    RAISE EXCEPTION 'isolation migration identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.updated_at < OLD.updated_at OR NEW.version < OLD.version
     OR (ROW(NEW.state,NEW.resume_state,NEW.cursor) IS DISTINCT FROM ROW(OLD.state,OLD.resume_state,OLD.cursor)
         AND NEW.version <= OLD.version) THEN
    RAISE EXCEPTION 'isolation migration version must advance with state changes' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

COMMIT;
