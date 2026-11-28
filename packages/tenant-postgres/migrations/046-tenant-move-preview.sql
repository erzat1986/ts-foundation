BEGIN;

CREATE TABLE foundation.tenant_move_preview (
  id uuid PRIMARY KEY,
  source_tenant_id text NOT NULL REFERENCES foundation.tenant(id) ON DELETE RESTRICT,
  target_parent_id text NOT NULL REFERENCES foundation.tenant(id) ON DELETE RESTRICT,
  actor_subject_id text NOT NULL CHECK(length(actor_subject_id) BETWEEN 1 AND 200 AND btrim(actor_subject_id)=actor_subject_id),
  actor_session_ref text NOT NULL CHECK(length(actor_session_ref) BETWEEN 1 AND 200 AND btrim(actor_session_ref)=actor_session_ref),
  preview_key_hash text NOT NULL CHECK(preview_key_hash ~ '^[a-f0-9]{64}$'),
  preview_input_hash text NOT NULL CHECK(preview_input_hash ~ '^[a-f0-9]{64}$'),
  plan_hash text NOT NULL CHECK(plan_hash ~ '^[a-f0-9]{64}$'),
  plan_snapshot jsonb NOT NULL CHECK(jsonb_typeof(plan_snapshot)='object'),
  grant_summary jsonb NOT NULL CHECK(jsonb_typeof(grant_summary)='object'),
  request_id text NOT NULL CHECK(length(request_id) BETWEEN 1 AND 200 AND btrim(request_id)=request_id),
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'PREVIEWED' CHECK(state IN ('PREVIEWED','STARTING','PENDING','COMPLETE')),
  execution_key_hash text CHECK(execution_key_hash IS NULL OR execution_key_hash ~ '^[a-f0-9]{64}$'),
  execution_input_hash text CHECK(execution_input_hash IS NULL OR execution_input_hash ~ '^[a-f0-9]{64}$'),
  execution_request_id text CHECK(execution_request_id IS NULL OR (length(execution_request_id) BETWEEN 1 AND 200 AND btrim(execution_request_id)=execution_request_id)),
  intent_id uuid REFERENCES foundation.security_intent(id) ON DELETE RESTRICT,
  execution_result jsonb CHECK(execution_result IS NULL OR jsonb_typeof(execution_result)='object'),
  execution_owner uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(actor_subject_id,preview_key_hash),
  CHECK((execution_owner IS NULL)=(lease_until IS NULL)),
  CHECK((state='STARTING')=(execution_owner IS NOT NULL)),
  CHECK(state='PREVIEWED' OR (execution_key_hash IS NOT NULL AND execution_input_hash IS NOT NULL AND execution_request_id IS NOT NULL)),
  CHECK((state IN ('PENDING','COMPLETE'))=(intent_id IS NOT NULL)),
  CHECK((state='COMPLETE')=(execution_result IS NOT NULL)),
  CHECK((execution_key_hash IS NULL)=(execution_input_hash IS NULL)),
  CHECK((execution_key_hash IS NULL)=(execution_request_id IS NULL))
);
CREATE INDEX tenant_move_preview_by_plan ON foundation.tenant_move_preview(plan_hash,source_tenant_id,actor_subject_id);
CREATE INDEX tenant_move_preview_expiry ON foundation.tenant_move_preview(expires_at) WHERE state='PREVIEWED';
CREATE INDEX tenant_move_command_plan_version_idx ON foundation.tenant_move_command(plan_hash,source_version);

CREATE FUNCTION foundation.guard_tenant_move_preview() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF ROW(NEW.id,NEW.source_tenant_id,NEW.target_parent_id,NEW.actor_subject_id,NEW.actor_session_ref,
         NEW.preview_key_hash,NEW.preview_input_hash,NEW.plan_hash,NEW.plan_snapshot,NEW.grant_summary,NEW.request_id,
         NEW.expires_at,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.id,OLD.source_tenant_id,OLD.target_parent_id,OLD.actor_subject_id,OLD.actor_session_ref,
         OLD.preview_key_hash,OLD.preview_input_hash,OLD.plan_hash,OLD.plan_snapshot,OLD.grant_summary,OLD.request_id,
         OLD.expires_at,OLD.created_at) THEN
    RAISE EXCEPTION 'tenant move preview intent is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.execution_key_hash IS NOT NULL AND
       ROW(NEW.execution_key_hash,NEW.execution_input_hash,NEW.execution_request_id) IS DISTINCT FROM
       ROW(OLD.execution_key_hash,OLD.execution_input_hash,OLD.execution_request_id) THEN
    RAISE EXCEPTION 'tenant move execution idempotency is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.intent_id IS NOT NULL AND NEW.intent_id IS DISTINCT FROM OLD.intent_id THEN
    RAISE EXCEPTION 'tenant move security intent is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.execution_result IS NOT NULL AND NEW.execution_result IS DISTINCT FROM OLD.execution_result THEN
    RAISE EXCEPTION 'tenant move result is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
       (OLD.state='PREVIEWED' AND NEW.state='STARTING') OR
       (OLD.state='STARTING' AND NEW.state IN ('PREVIEWED','PENDING','COMPLETE')) OR
       (OLD.state='PENDING' AND NEW.state='COMPLETE')) THEN
    RAISE EXCEPTION 'invalid tenant move preview state transition' USING ERRCODE='23514';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state OR NEW.intent_id IS DISTINCT FROM OLD.intent_id
      OR NEW.execution_result IS DISTINCT FROM OLD.execution_result THEN
    IF NEW.updated_at < OLD.updated_at THEN RAISE EXCEPTION 'tenant move preview timestamp regressed' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END
$body$;
CREATE TRIGGER tenant_move_preview_guard BEFORE UPDATE ON foundation.tenant_move_preview
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_tenant_move_preview();

COMMIT;
