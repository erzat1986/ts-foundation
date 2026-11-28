BEGIN;

-- Old PENDING receipts were persisted before execute and cannot prove whether
-- the provider call started. Preserve them as UNKNOWN so recovery only queries.
UPDATE foundation.tenant_purge_step_receipt
SET status='UNKNOWN', version=version+1, updated_at=clock_timestamp()
WHERE status='PENDING';

ALTER TABLE foundation.tenant_purge_step_receipt
  DROP CONSTRAINT tenant_purge_step_receipt_status_check;
ALTER TABLE foundation.tenant_purge_step_receipt
  ADD CONSTRAINT tenant_purge_step_receipt_status_check
  CHECK (status IN ('PENDING','DISPATCHING','CONFIRMED','FAILED_NO_EFFECT','UNKNOWN'));

CREATE OR REPLACE FUNCTION foundation.guard_tenant_purge_step_identity() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE
  retry_attempt boolean := OLD.status='FAILED_NO_EFFECT' AND NEW.status='PENDING'
    AND NEW.operation_key IS DISTINCT FROM OLD.operation_key;
BEGIN
  IF ROW(NEW.workflow_id,NEW.step_key,NEW.provider_id,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.workflow_id,OLD.step_key,OLD.provider_id,OLD.created_at) THEN
    RAISE EXCEPTION 'tenant purge step identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.operation_key IS DISTINCT FROM OLD.operation_key AND NOT retry_attempt THEN
    RAISE EXCEPTION 'operation key may rotate only after confirmed no-effect retry' USING ERRCODE='23514';
  END IF;
  IF OLD.status='CONFIRMED' OR NEW.version <= OLD.version OR NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'tenant purge step receipt is terminal or version did not advance' USING ERRCODE='23514';
  END IF;
  IF NOT (
    (OLD.status='PENDING' AND NEW.status IN ('DISPATCHING','UNKNOWN')) OR
    (OLD.status='DISPATCHING' AND NEW.status IN ('CONFIRMED','FAILED_NO_EFFECT','UNKNOWN')) OR
    (OLD.status='UNKNOWN' AND NEW.status IN ('CONFIRMED','FAILED_NO_EFFECT','UNKNOWN')) OR
    retry_attempt
  ) THEN
    RAISE EXCEPTION 'invalid tenant purge step receipt transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;

COMMIT;
