BEGIN;

CREATE OR REPLACE FUNCTION foundation.assert_membership_patch_intent(p_intent_id uuid)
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
  IF COALESCE(operation_kind='MEMBERSHIP' AND operation_name='MEMBERSHIP_PATCH',false) IS DISTINCT FROM FOUND THEN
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

COMMIT;
