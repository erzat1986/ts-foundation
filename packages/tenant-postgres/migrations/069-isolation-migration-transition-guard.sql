BEGIN;

CREATE FUNCTION foundation.guard_isolation_migration_transition() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE
  cursor_state text;
  allowed boolean := false;
  dataset_count integer;
BEGIN
  dataset_count := jsonb_array_length(NEW.dataset_ids);
  IF OLD.state IS DISTINCT FROM NEW.state THEN
    IF OLD.state='REQUESTED' AND NEW.state='WRITE_FROZEN'
      OR OLD.state='WRITE_FROZEN' AND NEW.state='COPYING'
      OR OLD.state='COPYING' AND NEW.state='VERIFYING'
      OR OLD.state='VERIFYING' AND NEW.state='ALL_FROZEN'
      OR OLD.state='ALL_FROZEN' AND NEW.state='SWITCHED'
      OR OLD.state='SWITCHED' AND NEW.state='VERIFYING_TARGET'
      OR OLD.state='VERIFYING_TARGET' AND NEW.state='UNFREEZING'
      OR OLD.state='UNFREEZING' AND NEW.state='COMPLETE'
      OR OLD.state='COMPLETE' AND NEW.state='ROLLBACK_COPYING'
      OR OLD.state='ROLLBACK_COPYING' AND NEW.state='ROLLBACK_VERIFYING'
      OR OLD.state='ROLLBACK_VERIFYING' AND NEW.state IN ('ROLLBACK_COPYING','ROLLBACK_RESTORING')
      OR OLD.state='ROLLBACK_RESTORING' AND NEW.state='ROLLED_BACK' THEN
      allowed := NEW.resume_state IS NULL;
    ELSIF OLD.state IN ('REQUESTED','WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED',
        'VERIFYING_TARGET','UNFREEZING','ROLLBACK_COPYING','ROLLBACK_VERIFYING','ROLLBACK_RESTORING')
      AND NEW.state IN ('BLOCKED_AUTH','UNKNOWN','FAILED') THEN
      allowed := NEW.resume_state=OLD.state;
      IF NEW.cursor<>OLD.cursor THEN
        RAISE EXCEPTION 'isolation migration failure transition cannot change cursor' USING ERRCODE='23514';
      END IF;
    ELSIF OLD.state IN ('BLOCKED_AUTH','FAILED') AND NEW.state=OLD.resume_state THEN
      allowed := NEW.resume_state IS NULL;
      IF NEW.cursor<>OLD.cursor THEN
        RAISE EXCEPTION 'isolation migration resume cannot change cursor' USING ERRCODE='23514';
      END IF;
    ELSIF OLD.state='UNKNOWN' AND NEW.state='BLOCKED_AUTH' THEN
      allowed := NEW.resume_state=OLD.resume_state AND NEW.resume_state IS NOT NULL;
      IF NEW.cursor<>OLD.cursor THEN
        RAISE EXCEPTION 'isolation migration authorization block cannot change cursor' USING ERRCODE='23514';
      END IF;
    END IF;
    IF NOT allowed THEN
      RAISE EXCEPTION 'invalid isolation migration state transition' USING ERRCODE='23514';
    END IF;
    IF OLD.state='COPYING' AND NEW.state='VERIFYING'
        AND (OLD.cursor<>dataset_count-1 OR NEW.cursor<>0)
      OR OLD.state='VERIFYING' AND NEW.state='ALL_FROZEN'
        AND (OLD.cursor<>dataset_count-1 OR NEW.cursor<>0)
      OR OLD.state='ROLLBACK_VERIFYING' AND NEW.state='ROLLBACK_RESTORING'
        AND (OLD.cursor<>dataset_count-1 OR NEW.cursor<>0)
      OR OLD.state='WRITE_FROZEN' AND NEW.state='COPYING' AND NEW.cursor<>0
      OR OLD.state='COMPLETE' AND NEW.state='ROLLBACK_COPYING' AND NEW.cursor<>0
      OR OLD.state='ROLLBACK_COPYING' AND NEW.state='ROLLBACK_VERIFYING' AND NEW.cursor<>OLD.cursor
      OR OLD.state='ROLLBACK_VERIFYING' AND NEW.state='ROLLBACK_COPYING' AND NEW.cursor<>OLD.cursor+1 THEN
      RAISE EXCEPTION 'isolation migration cursor does not match the state transition' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.state IN ('COPYING','VERIFYING','ROLLBACK_COPYING','ROLLBACK_VERIFYING')
      AND NEW.resume_state IS NULL AND NEW.cursor IS DISTINCT FROM OLD.cursor THEN
    IF NEW.cursor <> OLD.cursor+1 THEN
      RAISE EXCEPTION 'isolation migration cursor must advance one dataset at a time' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.cursor IS DISTINCT FROM OLD.cursor AND NEW.state NOT IN ('BLOCKED_AUTH','UNKNOWN','FAILED') THEN
    RAISE EXCEPTION 'isolation migration cursor cannot change in this state' USING ERRCODE='23514';
  END IF;

  cursor_state := COALESCE(NEW.resume_state,NEW.state);
  IF cursor_state IN ('COPYING','VERIFYING','ROLLBACK_COPYING','ROLLBACK_VERIFYING') THEN
    IF NEW.cursor < 0 OR NEW.cursor >= dataset_count THEN
      RAISE EXCEPTION 'isolation migration cursor is outside the dataset snapshot' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.cursor <> 0 THEN
    RAISE EXCEPTION 'isolation migration cursor must be zero outside dataset steps' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;

CREATE TRIGGER isolation_migration_transition_guard
  BEFORE UPDATE ON foundation.isolation_migration
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_isolation_migration_transition();

COMMIT;
