BEGIN;

ALTER TABLE foundation.security_intent DROP CONSTRAINT security_intent_operation_check;
ALTER TABLE foundation.security_intent ADD CONSTRAINT security_intent_operation_check
  CHECK (operation IS NULL OR (kind='TENANT' AND operation IN ('SUBTREE_MOVE','TENANT_PURGE'))
    OR (kind='GRANT' AND operation='GRANT_PATCH'));

CREATE TABLE foundation.grant_patch_intent (
  intent_id uuid PRIMARY KEY REFERENCES foundation.security_intent(id) ON DELETE CASCADE,
  source_tenant_id text NOT NULL REFERENCES foundation.tenant(id) ON DELETE RESTRICT,
  target_tenant_id text NOT NULL REFERENCES foundation.tenant(id) ON DELETE RESTRICT,
  subject_id text NOT NULL REFERENCES foundation.identity_subject(id) ON DELETE RESTRICT,
  resource text NOT NULL CHECK(length(resource)>0 AND resource<>'*'),
  actions text[] NOT NULL CHECK(cardinality(actions)>0 AND NOT ('*'=ANY(actions))),
  include_descendants boolean NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION foundation.assert_grant_patch_intent(p_intent_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  operation_kind text;
  operation_name text;
  grant_id text;
  expected_version integer;
  has_patch boolean;
  actual_version integer;
  actual_state text;
  actual_target_tenant_id text;
BEGIN
  SELECT kind,operation,target_id,security_intent.expected_version
    INTO operation_kind,operation_name,grant_id,expected_version
    FROM foundation.security_intent WHERE id=p_intent_id;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM foundation.grant_patch_intent WHERE intent_id=p_intent_id) THEN
      RAISE EXCEPTION 'grant patch intent has no security intent' USING ERRCODE='23514';
    END IF;
    RETURN;
  END IF;
  SELECT EXISTS(SELECT 1 FROM foundation.grant_patch_intent WHERE intent_id=p_intent_id) INTO has_patch;
  IF (COALESCE(operation_kind='GRANT' AND operation_name='GRANT_PATCH',false) IS DISTINCT FROM has_patch) THEN
    RAISE EXCEPTION 'grant patch command must match GRANT_PATCH intent' USING ERRCODE='23514';
  END IF;
  IF has_patch THEN
    SELECT version,state,target_tenant_id INTO actual_version,actual_state,actual_target_tenant_id
      FROM foundation.access_grant WHERE id=grant_id;
    IF actual_version IS DISTINCT FROM expected_version OR actual_state IS DISTINCT FROM 'ACTIVE' OR
       actual_target_tenant_id IS DISTINCT FROM (SELECT source_tenant_id FROM foundation.grant_patch_intent WHERE intent_id=p_intent_id) THEN
      RAISE EXCEPTION 'grant patch command source version is stale' USING ERRCODE='23514';
    END IF;
  END IF;
END;
$$;

CREATE FUNCTION foundation.check_grant_patch_intent_consistency()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE changed_id uuid;
BEGIN
  IF TG_TABLE_NAME='security_intent' THEN
    IF TG_OP='UPDATE' AND ROW(NEW.kind,NEW.operation,NEW.target_id,NEW.expected_version)
      IS NOT DISTINCT FROM ROW(OLD.kind,OLD.operation,OLD.target_id,OLD.expected_version) THEN
      RETURN NULL;
    END IF;
    changed_id := CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END;
  ELSE
    changed_id := CASE WHEN TG_OP='DELETE' THEN OLD.intent_id ELSE NEW.intent_id END;
  END IF;
  PERFORM foundation.assert_grant_patch_intent(changed_id);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER security_intent_grant_patch_consistency
AFTER INSERT OR UPDATE OR DELETE ON foundation.security_intent
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION foundation.check_grant_patch_intent_consistency();
CREATE CONSTRAINT TRIGGER grant_patch_intent_security_consistency
AFTER INSERT OR UPDATE OR DELETE ON foundation.grant_patch_intent
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION foundation.check_grant_patch_intent_consistency();

CREATE FUNCTION foundation.prevent_grant_patch_snapshot_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD IS DISTINCT FROM NEW THEN
    RAISE EXCEPTION 'grant patch authorization snapshot is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER grant_patch_intent_immutable BEFORE UPDATE ON foundation.grant_patch_intent
  FOR EACH ROW EXECUTE FUNCTION foundation.prevent_grant_patch_snapshot_change();

COMMIT;
