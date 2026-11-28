BEGIN;

-- 027 established MIGRATING/VERIFYING -> UNKNOWN, but did not allow a later
-- authoritative result to settle that same durable intent after reconciliation.
CREATE OR REPLACE FUNCTION foundation.guard_provisioning_resource_update() RETURNS trigger LANGUAGE plpgsql AS $body$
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
    OR (OLD.step='MIGRATE' AND OLD.status IN ('MIGRATING','UNKNOWN') AND NEW.status IN ('MIGRATED','UNKNOWN','FAILED'))
    OR (OLD.step='VERIFY' AND OLD.status IN ('VERIFYING','UNKNOWN') AND NEW.status IN ('VERIFIED','UNKNOWN','FAILED'))
  ) THEN
    RAISE EXCEPTION 'invalid provisioning resource state transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;

COMMIT;
