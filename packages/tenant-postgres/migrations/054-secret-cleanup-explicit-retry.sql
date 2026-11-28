BEGIN;

CREATE OR REPLACE FUNCTION foundation.guard_secret_intent_identity() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE
  cleanup_retry boolean := OLD.cleanup_no_effect
    AND OLD.state='CLEANUP_PENDING'
    AND NEW.state='DELETE_UNKNOWN'
    AND NOT NEW.cleanup_no_effect
    AND NEW.delete_key IS DISTINCT FROM OLD.delete_key;
BEGIN
  IF NEW.owner_kind IS DISTINCT FROM OLD.owner_kind OR NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.owner_slot IS DISTINCT FROM OLD.owner_slot OR
     NEW.operation IS DISTINCT FROM OLD.operation OR NEW.expected_owner_version IS DISTINCT FROM OLD.expected_owner_version OR
     NEW.actor_subject_id IS DISTINCT FROM OLD.actor_subject_id OR NEW.actor_session_ref IS DISTINCT FROM OLD.actor_session_ref OR
     NEW.provider_id IS DISTINCT FROM OLD.provider_id OR NEW.write_key IS DISTINCT FROM OLD.write_key THEN
    RAISE EXCEPTION 'secret intent identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.delete_key IS DISTINCT FROM OLD.delete_key AND NOT cleanup_retry THEN
    RAISE EXCEPTION 'delete key may rotate only after confirmed cleanup no-effect' USING ERRCODE='23514';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'secret intent version must advance once' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END
$body$;

COMMIT;
