BEGIN;

ALTER TABLE foundation.security_intent DROP CONSTRAINT security_intent_operation_check;
ALTER TABLE foundation.security_intent ADD CONSTRAINT security_intent_operation_check
  CHECK (operation IS NULL
    OR (kind='TENANT' AND operation IN ('SUBTREE_MOVE','TENANT_PURGE'))
    OR (kind='GRANT' AND operation='GRANT_PATCH')
    OR (kind='MEMBERSHIP' AND operation='MEMBERSHIP_PATCH'));

CREATE TABLE foundation.membership_patch_intent (
  intent_id uuid PRIMARY KEY REFERENCES foundation.security_intent(id) ON DELETE CASCADE,
  source_state text NOT NULL CHECK(source_state IN ('ACTIVE','REVOKED')),
  destination_subject_id text NOT NULL REFERENCES foundation.identity_subject(id) ON DELETE RESTRICT,
  destination_expected_version integer NOT NULL CHECK(destination_expected_version BETWEEN 0 AND 2147483647),
  destination_state text CHECK(destination_state IS NULL OR destination_state IN ('ACTIVE','REVOKED')),
  requested_state text NOT NULL CHECK(requested_state IN ('ACTIVE','REVOKED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK((destination_expected_version=0)=(destination_state IS NULL))
);

CREATE FUNCTION foundation.assert_membership_patch_intent(p_intent_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  operation_kind text;
  operation_name text;
  tenant_key text;
  source_subject text;
  source_version integer;
  source_row foundation.membership%ROWTYPE;
  snapshot foundation.membership_patch_intent%ROWTYPE;
  destination_row foundation.membership%ROWTYPE;
BEGIN
  SELECT kind,operation,target_id,subject_id,expected_version
    INTO operation_kind,operation_name,tenant_key,source_subject,source_version
    FROM foundation.security_intent WHERE id=p_intent_id;
  IF NOT FOUND THEN
    IF EXISTS(SELECT 1 FROM foundation.membership_patch_intent WHERE intent_id=p_intent_id) THEN
      RAISE EXCEPTION 'membership patch intent has no security intent' USING ERRCODE='23514';
    END IF;
    RETURN;
  END IF;
  SELECT * INTO snapshot FROM foundation.membership_patch_intent WHERE intent_id=p_intent_id;
  IF (operation_kind='MEMBERSHIP' AND operation_name='MEMBERSHIP_PATCH') IS DISTINCT FROM FOUND THEN
    RAISE EXCEPTION 'membership patch command must match MEMBERSHIP_PATCH intent' USING ERRCODE='23514';
  END IF;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO source_row FROM foundation.membership WHERE tenant_id=tenant_key AND subject_id=source_subject;
  IF NOT FOUND OR source_row.version<>source_version OR source_row.state<>snapshot.source_state THEN
    RAISE EXCEPTION 'membership patch source snapshot is stale' USING ERRCODE='23514';
  END IF;
  IF snapshot.destination_subject_id=source_subject THEN
    IF snapshot.destination_expected_version<>source_version OR snapshot.destination_state<>snapshot.source_state THEN
      RAISE EXCEPTION 'membership patch source target snapshot mismatch' USING ERRCODE='23514';
    END IF;
  ELSE
    SELECT * INTO destination_row FROM foundation.membership WHERE tenant_id=tenant_key AND subject_id=snapshot.destination_subject_id;
    IF snapshot.destination_expected_version=0 THEN
      IF FOUND OR snapshot.destination_state IS NOT NULL THEN
        RAISE EXCEPTION 'membership patch target snapshot mismatch' USING ERRCODE='23514';
      END IF;
    ELSIF NOT FOUND OR destination_row.version<>snapshot.destination_expected_version OR destination_row.state<>snapshot.destination_state OR destination_row.state<>'REVOKED' THEN
      RAISE EXCEPTION 'membership patch target snapshot is stale' USING ERRCODE='23514';
    END IF;
  END IF;
END;
$$;

CREATE FUNCTION foundation.check_membership_patch_intent_consistency()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE changed_id uuid;
BEGIN
  IF TG_TABLE_NAME='security_intent' THEN
    IF TG_OP='UPDATE' AND ROW(NEW.kind,NEW.operation,NEW.target_id,NEW.subject_id,NEW.expected_version)
      IS NOT DISTINCT FROM ROW(OLD.kind,OLD.operation,OLD.target_id,OLD.subject_id,OLD.expected_version) THEN
      RETURN NULL;
    END IF;
    changed_id := CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END;
  ELSE
    changed_id := CASE WHEN TG_OP='DELETE' THEN OLD.intent_id ELSE NEW.intent_id END;
  END IF;
  PERFORM foundation.assert_membership_patch_intent(changed_id);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER security_intent_membership_patch_consistency
AFTER INSERT OR UPDATE OR DELETE ON foundation.security_intent
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION foundation.check_membership_patch_intent_consistency();
CREATE CONSTRAINT TRIGGER membership_patch_intent_security_consistency
AFTER INSERT OR UPDATE OR DELETE ON foundation.membership_patch_intent
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION foundation.check_membership_patch_intent_consistency();

CREATE FUNCTION foundation.prevent_membership_patch_snapshot_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD IS DISTINCT FROM NEW THEN
    RAISE EXCEPTION 'membership patch authorization snapshot is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER membership_patch_intent_immutable BEFORE UPDATE ON foundation.membership_patch_intent
  FOR EACH ROW EXECUTE FUNCTION foundation.prevent_membership_patch_snapshot_change();

COMMIT;
