BEGIN;

ALTER TABLE foundation.security_intent DROP CONSTRAINT security_intent_operation_check;
ALTER TABLE foundation.security_intent ADD CONSTRAINT security_intent_operation_check
  CHECK (operation IS NULL OR (kind='TENANT' AND operation IN ('SUBTREE_MOVE','TENANT_PURGE')));

ALTER TABLE foundation.workflow
  ADD CONSTRAINT workflow_id_tenant_unique UNIQUE (id, tenant_id);

CREATE TABLE foundation.tenant_lifecycle (
  tenant_id text PRIMARY KEY REFERENCES foundation.tenant(id) ON DELETE RESTRICT,
  archived_at timestamptz NOT NULL,
  purge_eligible_at timestamptz NOT NULL,
  archived_by text NOT NULL CHECK (length(archived_by) BETWEEN 1 AND 200 AND btrim(archived_by)=archived_by),
  version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  CHECK (purge_eligible_at >= archived_at)
);

CREATE TABLE foundation.tenant_purge_confirmation (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 200 AND btrim(id)=id),
  tenant_id text NOT NULL REFERENCES foundation.tenant(id) ON DELETE RESTRICT,
  actor_subject_id text NOT NULL CHECK (length(actor_subject_id) BETWEEN 1 AND 200 AND btrim(actor_subject_id)=actor_subject_id),
  actor_session_ref text NOT NULL CHECK (length(actor_session_ref) BETWEEN 1 AND 200 AND btrim(actor_session_ref)=actor_session_ref),
  expected_tenant_version integer NOT NULL CHECK (expected_tenant_version BETWEEN 1 AND 2147483647),
  expires_at timestamptz NOT NULL,
  consumed_workflow_id text UNIQUE REFERENCES foundation.workflow(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX tenant_purge_confirmation_expiry ON foundation.tenant_purge_confirmation(expires_at) WHERE consumed_workflow_id IS NULL;

CREATE TABLE foundation.tenant_purge_workflow (
  workflow_id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES foundation.tenant(id) ON DELETE RESTRICT,
  confirmation_id text NOT NULL UNIQUE REFERENCES foundation.tenant_purge_confirmation(id) ON DELETE RESTRICT,
  initiator_subject_id text NOT NULL CHECK (length(initiator_subject_id) BETWEEN 1 AND 200 AND btrim(initiator_subject_id)=initiator_subject_id),
  initiator_session_ref text NOT NULL CHECK (length(initiator_session_ref) BETWEEN 1 AND 200 AND btrim(initiator_session_ref)=initiator_session_ref),
  authorized_subject_id text NOT NULL CHECK (length(authorized_subject_id) BETWEEN 1 AND 200 AND btrim(authorized_subject_id)=authorized_subject_id),
  module_hooks jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    CASE WHEN jsonb_typeof(module_hooks)='array' THEN jsonb_array_length(module_hooks)<=256 ELSE false END),
  expected_tenant_version integer NOT NULL CHECK (expected_tenant_version BETWEEN 1 AND 2147483647),
  state text NOT NULL CHECK (state IN ('PENDING','RUNNING','BLOCKED_AUTH','UNKNOWN','FAILED','COMPLETE')),
  step text NOT NULL CHECK (step IN ('CHECK_CHILDREN','FREEZE','MODULE_HOOKS','DATA_CLEANUP','SECRET_CLEANUP','TOMBSTONE','COMPLETE')),
  resume_step text CHECK (resume_step IN ('CHECK_CHILDREN','FREEZE','MODULE_HOOKS','DATA_CLEANUP','SECRET_CLEANUP','TOMBSTONE','COMPLETE')),
  security_intent_id uuid REFERENCES foundation.security_intent(id) ON DELETE RESTRICT,
  cursor integer NOT NULL DEFAULT 0 CHECK (cursor BETWEEN 0 AND 10000),
  owner text CHECK (owner IS NULL OR (length(owner) BETWEEN 1 AND 200 AND btrim(owner)=owner)),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 2147483647),
  lease_until timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, workflow_id),
  FOREIGN KEY (workflow_id, tenant_id) REFERENCES foundation.workflow(id, tenant_id) ON DELETE RESTRICT,
  CHECK ((state IN ('BLOCKED_AUTH','UNKNOWN','FAILED')) = (resume_step IS NOT NULL)),
  CHECK ((owner IS NULL) = (lease_until IS NULL)),
  CHECK ((state='COMPLETE') = (step='COMPLETE'))
);
CREATE UNIQUE INDEX tenant_purge_one_active_per_tenant
  ON foundation.tenant_purge_workflow(tenant_id)
  WHERE state NOT IN ('COMPLETE');
CREATE INDEX tenant_purge_recovery
  ON foundation.tenant_purge_workflow(state, updated_at)
  WHERE state NOT IN ('COMPLETE');

CREATE FUNCTION foundation.guard_tenant_purge_workflow() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE hook jsonb; hook_id text; hook_provider text;
BEGIN
  IF jsonb_typeof(NEW.module_hooks)<>'array' THEN
    RAISE EXCEPTION 'invalid tenant purge hook snapshot' USING ERRCODE='23514';
  END IF;
  IF jsonb_array_length(NEW.module_hooks)>256 THEN
    RAISE EXCEPTION 'tenant purge hook snapshot is too large' USING ERRCODE='23514';
  END IF;
  FOR hook IN SELECT value FROM jsonb_array_elements(NEW.module_hooks) LOOP
    hook_id := hook->>'id'; hook_provider := hook->>'providerId';
    IF jsonb_typeof(hook)<>'object' THEN
      RAISE EXCEPTION 'invalid tenant purge hook snapshot item' USING ERRCODE='23514';
    END IF;
    IF jsonb_object_length(hook)<>2 OR hook - ARRAY['id','providerId']<>'{}'::jsonb
       OR jsonb_typeof(hook->'id')<>'string' OR jsonb_typeof(hook->'providerId')<>'string'
       OR hook_id IS NULL OR length(hook_id) NOT BETWEEN 1 AND 140 OR btrim(hook_id)<>hook_id
       OR hook_provider IS NULL OR length(hook_provider) NOT BETWEEN 1 AND 200 OR btrim(hook_provider)<>hook_provider THEN
      RAISE EXCEPTION 'invalid tenant purge hook snapshot item' USING ERRCODE='23514';
    END IF;
  END LOOP;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.module_hooks) AS item(value) GROUP BY value->>'id' HAVING count(*)>1) THEN
    RAISE EXCEPTION 'duplicate tenant purge hook id' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND ROW(NEW.workflow_id,NEW.tenant_id,NEW.confirmation_id,NEW.initiator_subject_id,NEW.initiator_session_ref,
         NEW.authorized_subject_id,NEW.module_hooks,NEW.expected_tenant_version,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.workflow_id,OLD.tenant_id,OLD.confirmation_id,OLD.initiator_subject_id,OLD.initiator_session_ref,
                         OLD.authorized_subject_id,OLD.module_hooks,OLD.expected_tenant_version,OLD.created_at) THEN
    RAISE EXCEPTION 'tenant purge workflow identity is immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND (NEW.version < OLD.version OR NEW.updated_at < OLD.updated_at
    OR (ROW(NEW.state,NEW.step,NEW.resume_step,NEW.cursor,NEW.owner,NEW.attempt,NEW.lease_until)
        IS DISTINCT FROM ROW(OLD.state,OLD.step,OLD.resume_step,OLD.cursor,OLD.owner,OLD.attempt,OLD.lease_until)
        AND NEW.version <= OLD.version)) THEN
    RAISE EXCEPTION 'tenant purge workflow version must advance with state changes' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;
CREATE TRIGGER tenant_purge_workflow_guard BEFORE INSERT OR UPDATE ON foundation.tenant_purge_workflow
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_tenant_purge_workflow();

CREATE FUNCTION foundation.guard_tenant_purge_security_intent() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE intent foundation.security_intent%ROWTYPE;
BEGIN
  IF TG_OP='UPDATE' AND OLD.security_intent_id IS NOT NULL AND NEW.security_intent_id IS DISTINCT FROM OLD.security_intent_id THEN
    RAISE EXCEPTION 'tenant purge security intent is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.security_intent_id IS NOT NULL THEN
    SELECT * INTO intent FROM foundation.security_intent WHERE id=NEW.security_intent_id;
    IF NOT FOUND OR intent.kind<>'TENANT' OR intent.operation<>'TENANT_PURGE'
       OR intent.target_id<>NEW.tenant_id OR intent.expected_version<>NEW.expected_tenant_version
       OR intent.actor_subject_id<>NEW.authorized_subject_id THEN
      RAISE EXCEPTION 'tenant purge security intent does not match job authority' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END
$body$;
CREATE TRIGGER tenant_purge_security_intent_insert_guard BEFORE INSERT ON foundation.tenant_purge_workflow
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_tenant_purge_security_intent();
CREATE TRIGGER tenant_purge_security_intent_update_guard BEFORE UPDATE OF security_intent_id ON foundation.tenant_purge_workflow
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_tenant_purge_security_intent();

CREATE TABLE foundation.tenant_purge_step_receipt (
  workflow_id text NOT NULL REFERENCES foundation.tenant_purge_workflow(workflow_id) ON DELETE RESTRICT,
  step_key text NOT NULL CHECK (length(step_key) BETWEEN 1 AND 240 AND btrim(step_key)=step_key),
  operation_key text NOT NULL UNIQUE CHECK (length(operation_key) BETWEEN 1 AND 240 AND btrim(operation_key)=operation_key),
  provider_id text NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 200 AND btrim(provider_id)=provider_id),
  status text NOT NULL CHECK (status IN ('PENDING','CONFIRMED','FAILED_NO_EFFECT','UNKNOWN')),
  receipt_reference text CHECK (receipt_reference IS NULL OR (length(receipt_reference) BETWEEN 1 AND 512 AND btrim(receipt_reference)=receipt_reference)),
  version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workflow_id,step_key),
  CHECK ((status='CONFIRMED') = (receipt_reference IS NOT NULL))
);

CREATE FUNCTION foundation.guard_tenant_purge_step_identity() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF ROW(NEW.workflow_id,NEW.step_key,NEW.operation_key,NEW.provider_id,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.workflow_id,OLD.step_key,OLD.operation_key,OLD.provider_id,OLD.created_at) THEN
    RAISE EXCEPTION 'tenant purge step identity is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.status='CONFIRMED' OR NEW.version <= OLD.version OR NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'tenant purge step receipt is terminal or version did not advance' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;
CREATE TRIGGER tenant_purge_step_identity_guard BEFORE UPDATE ON foundation.tenant_purge_step_receipt
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_tenant_purge_step_identity();

CREATE TABLE foundation.tenant_purge_tombstone (
  tenant_id text PRIMARY KEY REFERENCES foundation.tenant(id) ON DELETE RESTRICT,
  workflow_id text NOT NULL UNIQUE REFERENCES foundation.tenant_purge_workflow(workflow_id) ON DELETE RESTRICT,
  tombstoned_at timestamptz NOT NULL,
  final_tenant_version bigint NOT NULL CHECK (final_tenant_version BETWEEN 1 AND 9007199254740991)
);

ALTER TABLE foundation.security_freeze
  ADD COLUMN purge_workflow_id text REFERENCES foundation.tenant_purge_workflow(workflow_id) ON DELETE RESTRICT,
  ADD CONSTRAINT security_freeze_single_owner CHECK (NOT (migration_id IS NOT NULL AND purge_workflow_id IS NOT NULL));
CREATE UNIQUE INDEX security_freeze_purge_owner
  ON foundation.security_freeze(purge_workflow_id) WHERE purge_workflow_id IS NOT NULL;

COMMIT;
