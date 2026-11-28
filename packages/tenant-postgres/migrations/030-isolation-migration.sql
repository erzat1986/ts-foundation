BEGIN;

CREATE TABLE foundation.isolation_migration (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128 AND btrim(id) = id),
  tenant_id text NOT NULL REFERENCES foundation.tenant(id),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200 AND btrim(idempotency_key) = idempotency_key),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  authorized_subject_id text NOT NULL CHECK (length(authorized_subject_id) BETWEEN 1 AND 128 AND btrim(authorized_subject_id) = authorized_subject_id),
  state text NOT NULL CHECK (state IN (
    'REQUESTED','WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED',
    'VERIFYING_TARGET','UNFREEZING','COMPLETE','ROLLED_BACK',
    'BLOCKED_AUTH','UNKNOWN','FAILED'
  )),
  resume_state text CHECK (resume_state IN (
    'REQUESTED','WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED',
    'VERIFYING_TARGET','UNFREEZING'
  )),
  cursor integer NOT NULL DEFAULT 0 CHECK (cursor >= 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991),
  route_snapshots jsonb NOT NULL CHECK (jsonb_typeof(route_snapshots) = 'array' AND jsonb_array_length(route_snapshots) > 0),
  dataset_ids jsonb NOT NULL CHECK (jsonb_typeof(dataset_ids) = 'array' AND jsonb_array_length(dataset_ids) > 0),
  owner text CHECK (owner IS NULL OR (length(owner) BETWEEN 1 AND 200 AND btrim(owner) = owner)),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 2147483647),
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, idempotency_key),
  CHECK ((owner IS NULL) = (lease_until IS NULL)),
  CHECK ((state IN ('BLOCKED_AUTH','UNKNOWN','FAILED')) = (resume_state IS NOT NULL))
);

CREATE UNIQUE INDEX isolation_migration_one_active_per_tenant
  ON foundation.isolation_migration(tenant_id)
  WHERE state NOT IN ('COMPLETE','ROLLED_BACK');
CREATE INDEX isolation_migration_recovery
  ON foundation.isolation_migration(state, lease_until, created_at)
  WHERE state NOT IN ('COMPLETE','ROLLED_BACK');

ALTER TABLE foundation.security_freeze
  ADD COLUMN migration_id text REFERENCES foundation.isolation_migration(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX security_freeze_migration_owner
  ON foundation.security_freeze(migration_id) WHERE migration_id IS NOT NULL;

CREATE FUNCTION foundation.guard_isolation_migration_identity() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF ROW(NEW.id,NEW.tenant_id,NEW.idempotency_key,NEW.payload_hash,NEW.authorized_subject_id,
         NEW.route_snapshots,NEW.dataset_ids,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.id,OLD.tenant_id,OLD.idempotency_key,OLD.payload_hash,OLD.authorized_subject_id,
                         OLD.route_snapshots,OLD.dataset_ids,OLD.created_at) THEN
    RAISE EXCEPTION 'isolation migration identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.updated_at < OLD.updated_at OR NEW.version < OLD.version
     OR (ROW(NEW.state,NEW.resume_state,NEW.cursor) IS DISTINCT FROM ROW(OLD.state,OLD.resume_state,OLD.cursor)
         AND NEW.version <= OLD.version) THEN
    RAISE EXCEPTION 'isolation migration version must advance with state changes' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;

CREATE TRIGGER isolation_migration_identity_guard
  BEFORE UPDATE ON foundation.isolation_migration
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_isolation_migration_identity();

COMMIT;
