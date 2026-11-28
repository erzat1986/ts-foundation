CREATE FUNCTION foundation.is_valid_provisioning_routes(value jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT AS $body$
DECLARE
  item jsonb;
  binding_version numeric;
BEGIN
  IF jsonb_typeof(value) <> 'array' OR jsonb_array_length(value) NOT BETWEEN 1 AND 64 THEN RETURN false; END IF;
  FOR item IN SELECT element FROM jsonb_array_elements(value) AS elements(element) LOOP
    IF jsonb_typeof(item) <> 'object' OR (SELECT count(*) FROM jsonb_object_keys(item)) <> 3
      OR NOT (item ? 'moduleId') OR NOT (item ? 'alias')
      OR (item->>'moduleId') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'
      OR (item->>'alias') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'
      OR jsonb_typeof(item->'moduleId') <> 'string' OR jsonb_typeof(item->'alias') <> 'string'
      OR NOT (item ? 'expectedBindingVersion') THEN RETURN false; END IF;
    IF jsonb_typeof(item->'expectedBindingVersion') = 'null' THEN CONTINUE; END IF;
    IF jsonb_typeof(item->'expectedBindingVersion') <> 'number' THEN RETURN false; END IF;
    binding_version := (item->>'expectedBindingVersion')::numeric;
    IF binding_version < 1 OR binding_version > 9007199254740991 OR trunc(binding_version) <> binding_version THEN RETURN false; END IF;
  END LOOP;
  RETURN NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(value) AS routes(route)
    GROUP BY route->>'moduleId', route->>'alias' HAVING count(*) > 1
  );
END
$body$;

CREATE TABLE foundation.provisioning_plan (
  tenant_id text NOT NULL REFERENCES foundation.tenant(id),
  version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  target_kind text NOT NULL CHECK (target_kind IN ('CREATE_NEW','ADOPT_EXISTING')),
  provider_id text NOT NULL CHECK (provider_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'),
  target_ref text NOT NULL CHECK (target_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'),
  migration_policy_id text NOT NULL CHECK (migration_policy_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'),
  routes jsonb NOT NULL CHECK (foundation.is_valid_provisioning_routes(routes)),
  created_by text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 200),
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,version)
);
ALTER TABLE foundation.provisioning_plan ADD CONSTRAINT provisioning_plan_resource_identity
  UNIQUE (tenant_id,version,provider_id,target_kind,target_ref);

CREATE TABLE foundation.provisioning_plan_current (
  tenant_id text PRIMARY KEY REFERENCES foundation.tenant(id),
  version bigint NOT NULL,
  FOREIGN KEY (tenant_id,version) REFERENCES foundation.provisioning_plan(tenant_id,version)
);

ALTER TABLE foundation.workflow ADD COLUMN plan_version bigint;
ALTER TABLE foundation.workflow ADD CONSTRAINT workflow_plan_version_range
  CHECK (plan_version IS NULL OR plan_version BETWEEN 1 AND 9007199254740991);
ALTER TABLE foundation.workflow ADD CONSTRAINT workflow_plan_version_fk
  FOREIGN KEY (tenant_id,plan_version) REFERENCES foundation.provisioning_plan(tenant_id,version);
ALTER TABLE foundation.workflow ADD CONSTRAINT workflow_plan_resource_identity UNIQUE (id,tenant_id,plan_version);
CREATE FUNCTION foundation.require_provision_plan_version() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF NEW.type='PROVISION' AND NEW.plan_version IS NULL THEN
    RAISE EXCEPTION 'new provisioning workflows require a plan version' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;
CREATE TRIGGER workflow_provision_requires_plan_version
  BEFORE INSERT OR UPDATE OF type,plan_version ON foundation.workflow
  FOR EACH ROW EXECUTE FUNCTION foundation.require_provision_plan_version();

CREATE FUNCTION foundation.is_safe_provisioning_proof(proof_value jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $body$
DECLARE item record; item_count integer := 0;
BEGIN
  IF jsonb_typeof(proof_value) <> 'object' THEN RETURN false; END IF;
  FOR item IN SELECT key,value FROM jsonb_each(proof_value) LOOP
    item_count := item_count + 1;
    IF item_count > 32 THEN RETURN false; END IF;
    IF item.key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'
       OR item.key ~* '(secret|password|token|credential|endpoint|dsn|connection)'
       OR jsonb_typeof(item.value) NOT IN ('string','number','boolean','null')
       OR jsonb_typeof(item.value)='string' AND length(item.value #>> '{}') > 200 THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END
$body$;

CREATE TABLE foundation.provisioning_resource (
  workflow_id text NOT NULL REFERENCES foundation.workflow(id),
  operation_key text NOT NULL UNIQUE CHECK (length(operation_key) BETWEEN 1 AND 200 AND btrim(operation_key)=operation_key),
  tenant_id text NOT NULL,
  plan_version bigint NOT NULL,
  provider_id text NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 200 AND btrim(provider_id)=provider_id),
  target_ref text NOT NULL CHECK (target_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'),
  target_kind text NOT NULL CHECK (target_kind IN ('CREATE_NEW','ADOPT_EXISTING')),
  step text NOT NULL CHECK (step IN ('CREATE','ADOPT','MIGRATE','VERIFY')),
  attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 1000),
  sequence bigint NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
  resource_ref text,
  ownership text CHECK (ownership IN ('CREATED_BY_JOB','ADOPTED_EXTERNAL')),
  status text NOT NULL CHECK (status IN ('PENDING','CREATE_UNKNOWN','RESOURCE_CONFIRMED','ADOPTED_EXTERNAL','MIGRATING','MIGRATED','VERIFYING','VERIFIED','UNKNOWN','FAILED')),
  outcome text CHECK (outcome IN ('CONFIRMED','FAILED_NO_EFFECT','UNKNOWN')),
  receipt_ref text,
  runtime_secret_ref text CHECK (runtime_secret_ref IS NULL OR runtime_secret_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'),
  proof jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (foundation.is_safe_provisioning_proof(proof)),
  version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workflow_id,operation_key),
  UNIQUE (workflow_id,sequence),
  FOREIGN KEY (workflow_id,tenant_id,plan_version) REFERENCES foundation.workflow(id,tenant_id,plan_version),
  FOREIGN KEY (tenant_id,plan_version,provider_id,target_kind,target_ref)
    REFERENCES foundation.provisioning_plan(tenant_id,version,provider_id,target_kind,target_ref),
  CHECK (resource_ref IS NULL OR (length(resource_ref) BETWEEN 1 AND 200 AND btrim(resource_ref)=resource_ref)),
  CHECK (receipt_ref IS NULL OR (length(receipt_ref) BETWEEN 1 AND 200 AND btrim(receipt_ref)=receipt_ref)),
  CHECK (target_kind <> 'ADOPT_EXISTING' OR ownership IS DISTINCT FROM 'CREATED_BY_JOB'),
  CHECK ((step='CREATE' AND target_kind='CREATE_NEW') OR (step='ADOPT' AND target_kind='ADOPT_EXISTING') OR step IN ('MIGRATE','VERIFY')),
  CHECK (CASE
    WHEN status IN ('RESOURCE_CONFIRMED','ADOPTED_EXTERNAL','MIGRATED','VERIFIED') THEN outcome IS NOT DISTINCT FROM 'CONFIRMED'
    WHEN status IN ('CREATE_UNKNOWN','UNKNOWN') THEN outcome IS NOT DISTINCT FROM 'UNKNOWN'
    WHEN status='FAILED' THEN outcome IS NOT DISTINCT FROM 'FAILED_NO_EFFECT'
    ELSE outcome IS NULL
  END),
  CHECK (status <> 'RESOURCE_CONFIRMED' OR (step='CREATE' AND target_kind='CREATE_NEW' AND ownership='CREATED_BY_JOB' AND resource_ref IS NOT NULL AND runtime_secret_ref IS NOT NULL)),
  CHECK (status <> 'ADOPTED_EXTERNAL' OR (step='ADOPT' AND target_kind='ADOPT_EXISTING' AND ownership='ADOPTED_EXTERNAL' AND resource_ref IS NOT NULL AND runtime_secret_ref IS NOT NULL)),
  CHECK (status <> 'MIGRATED' OR (step='MIGRATE' AND resource_ref IS NOT NULL AND ownership IS NOT NULL AND runtime_secret_ref IS NOT NULL)),
  CHECK (status <> 'VERIFIED' OR (step='VERIFY' AND resource_ref IS NOT NULL AND ownership IS NOT NULL AND runtime_secret_ref IS NOT NULL))
);
CREATE INDEX provisioning_resource_unknown_by_tenant
  ON foundation.provisioning_resource(tenant_id) WHERE status IN ('UNKNOWN','CREATE_UNKNOWN');

CREATE FUNCTION foundation.guard_provisioning_resource_update() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF ROW(NEW.workflow_id,NEW.operation_key,NEW.tenant_id,NEW.plan_version,NEW.provider_id,NEW.target_ref,NEW.target_kind,NEW.step,NEW.attempt,NEW.sequence,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.workflow_id,OLD.operation_key,OLD.tenant_id,OLD.plan_version,OLD.provider_id,OLD.target_ref,OLD.target_kind,OLD.step,OLD.attempt,OLD.sequence,OLD.created_at) THEN
    RAISE EXCEPTION 'provisioning resource identity is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.status IN ('RESOURCE_CONFIRMED','ADOPTED_EXTERNAL','MIGRATED','VERIFIED','FAILED') THEN
    RAISE EXCEPTION 'provisioning resource result is terminal' USING ERRCODE='23514';
  END IF;
  IF NOT (
    (OLD.step='CREATE' AND (OLD.status='PENDING' AND NEW.status IN ('RESOURCE_CONFIRMED','CREATE_UNKNOWN','FAILED')
      OR OLD.status='CREATE_UNKNOWN' AND NEW.status IN ('RESOURCE_CONFIRMED','CREATE_UNKNOWN','FAILED')))
    OR (OLD.step='ADOPT' AND (OLD.status='PENDING' AND NEW.status IN ('ADOPTED_EXTERNAL','UNKNOWN','FAILED')
      OR OLD.status='UNKNOWN' AND NEW.status IN ('ADOPTED_EXTERNAL','UNKNOWN','FAILED')))
    OR (OLD.step='MIGRATE' AND (OLD.status='MIGRATING' AND NEW.status IN ('MIGRATED','UNKNOWN','FAILED')
      OR OLD.status='UNKNOWN' AND NEW.status IN ('MIGRATED','UNKNOWN','FAILED')))
    OR (OLD.step='VERIFY' AND (OLD.status='VERIFYING' AND NEW.status IN ('VERIFIED','UNKNOWN','FAILED')
      OR OLD.status='UNKNOWN' AND NEW.status IN ('VERIFIED','UNKNOWN','FAILED')))
  ) THEN
    RAISE EXCEPTION 'invalid provisioning resource state transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;
CREATE TRIGGER provisioning_resource_update_guard
  BEFORE UPDATE ON foundation.provisioning_resource
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_provisioning_resource_update();

CREATE FUNCTION foundation.guard_provisioning_resource_insert() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF NEW.version <> 1 OR NEW.outcome IS NOT NULL OR NOT (
    (NEW.step IN ('CREATE','ADOPT') AND NEW.status='PENDING'
      AND NEW.resource_ref IS NULL AND NEW.ownership IS NULL AND NEW.receipt_ref IS NULL AND NEW.runtime_secret_ref IS NULL)
    OR (NEW.step='MIGRATE' AND NEW.status='MIGRATING' AND NEW.resource_ref IS NOT NULL AND NEW.ownership IS NOT NULL)
    OR (NEW.step='VERIFY' AND NEW.status='VERIFYING' AND NEW.resource_ref IS NOT NULL AND NEW.ownership IS NOT NULL
      AND NEW.runtime_secret_ref IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'provisioning resource must be inserted as an initial intent' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;
CREATE TRIGGER provisioning_resource_insert_guard
  BEFORE INSERT ON foundation.provisioning_resource
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_provisioning_resource_insert();

CREATE FUNCTION foundation.reject_provisioning_plan_mutation() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  RAISE EXCEPTION 'provisioning plans are immutable' USING ERRCODE='23514';
END
$body$;
CREATE TRIGGER provisioning_plan_immutable
  BEFORE UPDATE OR DELETE ON foundation.provisioning_plan
  FOR EACH ROW EXECUTE FUNCTION foundation.reject_provisioning_plan_mutation();
