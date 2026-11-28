CREATE FUNCTION foundation.assert_tenant_move_command_consistency(p_intent_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  intent_kind text;
  intent_operation text;
  expected_version integer;
  command_source_version integer;
  has_intent boolean;
  has_command boolean;
BEGIN
  SELECT kind, operation, security_intent.expected_version
    INTO intent_kind, intent_operation, expected_version
    FROM foundation.security_intent
    WHERE id = p_intent_id;
  has_intent := FOUND;

  SELECT source_version INTO command_source_version
    FROM foundation.tenant_move_command
    WHERE intent_id = p_intent_id;
  has_command := FOUND;

  IF NOT has_intent THEN
    IF has_command THEN
      RAISE EXCEPTION 'tenant move command has no security intent' USING ERRCODE = '23514';
    END IF;
    RETURN;
  END IF;

  IF (COALESCE(intent_kind = 'TENANT' AND intent_operation = 'SUBTREE_MOVE', false) IS DISTINCT FROM has_command) THEN
    RAISE EXCEPTION 'tenant move command must match SUBTREE_MOVE intent' USING ERRCODE = '23514';
  END IF;
  IF has_command AND command_source_version IS DISTINCT FROM expected_version THEN
    RAISE EXCEPTION 'tenant move command source version must match intent expected version' USING ERRCODE = '23514';
  END IF;
END;
$$;

CREATE FUNCTION foundation.check_tenant_move_command_consistency()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed_intent_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'security_intent' THEN
    changed_intent_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
    PERFORM foundation.assert_tenant_move_command_consistency(changed_intent_id);
  ELSE
    IF TG_OP = 'UPDATE' AND OLD.intent_id IS DISTINCT FROM NEW.intent_id THEN
      PERFORM foundation.assert_tenant_move_command_consistency(OLD.intent_id);
    END IF;
    changed_intent_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.intent_id ELSE NEW.intent_id END;
    PERFORM foundation.assert_tenant_move_command_consistency(changed_intent_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER security_intent_move_command_consistency
AFTER INSERT OR UPDATE OR DELETE ON foundation.security_intent
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION foundation.check_tenant_move_command_consistency();

CREATE CONSTRAINT TRIGGER tenant_move_command_intent_consistency
AFTER INSERT OR UPDATE OR DELETE ON foundation.tenant_move_command
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION foundation.check_tenant_move_command_consistency();

ALTER TABLE foundation.tenant_move_command
  ADD CONSTRAINT tenant_move_command_distinct_parents CHECK (source_parent_id <> new_parent_id);

CREATE FUNCTION foundation.validate_tenant_move_command_snapshot()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source_id text;
  expected_version integer;
  actual_parent_id text;
  actual_source_version integer;
  actual_target_version integer;
  actual_tree_version integer;
BEGIN
  -- 树锁与正式树写路径一致，使命令快照绑定同一树代次。
  PERFORM pg_advisory_xact_lock(73001, 1);
  SELECT version INTO actual_tree_version FROM foundation.tree_version WHERE singleton FOR UPDATE;
  IF actual_tree_version IS DISTINCT FROM NEW.tree_version THEN
    RAISE EXCEPTION 'tenant move command tree snapshot is stale' USING ERRCODE='23514';
  END IF;
  SELECT target_id, security_intent.expected_version INTO source_id, expected_version
    FROM foundation.security_intent WHERE id=NEW.intent_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant move command requires an intent' USING ERRCODE='23514'; END IF;
  -- 同一命令锁定source和target时按tenant id排序，避免相反方向的并发命令反序死锁。
  PERFORM id FROM foundation.tenant WHERE id IN (source_id, NEW.new_parent_id) ORDER BY id FOR UPDATE;
  SELECT parent_id, version INTO actual_parent_id, actual_source_version FROM foundation.tenant WHERE id=source_id;
  IF actual_parent_id IS DISTINCT FROM NEW.source_parent_id OR actual_source_version IS DISTINCT FROM expected_version OR
     NEW.source_version IS DISTINCT FROM expected_version THEN
    RAISE EXCEPTION 'tenant move command source snapshot is stale' USING ERRCODE='23514';
  END IF;
  SELECT version INTO actual_target_version FROM foundation.tenant WHERE id=NEW.new_parent_id;
  IF actual_target_version IS DISTINCT FROM NEW.target_version THEN
    RAISE EXCEPTION 'tenant move command target snapshot is stale' USING ERRCODE='23514';
  END IF;
  IF EXISTS (SELECT 1 FROM foundation.tenant_closure WHERE ancestor_id=source_id AND descendant_id=NEW.new_parent_id) THEN
    RAISE EXCEPTION 'tenant move command target is inside the moved subtree' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tenant_move_command_snapshot_guard
BEFORE INSERT OR UPDATE OF intent_id,source_parent_id,new_parent_id,source_version,target_version ON foundation.tenant_move_command
FOR EACH ROW EXECUTE FUNCTION foundation.validate_tenant_move_command_snapshot();

CREATE FUNCTION foundation.prevent_tenant_move_snapshot_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD IS DISTINCT FROM NEW THEN
    RAISE EXCEPTION 'tenant move authorization snapshot is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tenant_move_command_snapshot_immutable
BEFORE UPDATE ON foundation.tenant_move_command
FOR EACH ROW EXECUTE FUNCTION foundation.prevent_tenant_move_snapshot_change();

CREATE FUNCTION foundation.prevent_security_intent_snapshot_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.kind IS DISTINCT FROM NEW.kind OR OLD.operation IS DISTINCT FROM NEW.operation OR
     OLD.target_id IS DISTINCT FROM NEW.target_id OR OLD.subject_id IS DISTINCT FROM NEW.subject_id OR
     OLD.expected_version IS DISTINCT FROM NEW.expected_version OR
     OLD.actor_subject_id IS DISTINCT FROM NEW.actor_subject_id OR OLD.actor_session_ref IS DISTINCT FROM NEW.actor_session_ref THEN
    RAISE EXCEPTION 'security intent authorization snapshot is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER security_intent_snapshot_immutable
BEFORE UPDATE OF kind,operation,target_id,subject_id,expected_version,actor_subject_id,actor_session_ref ON foundation.security_intent
FOR EACH ROW EXECUTE FUNCTION foundation.prevent_security_intent_snapshot_change();
