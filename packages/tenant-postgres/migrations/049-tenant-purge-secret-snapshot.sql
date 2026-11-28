BEGIN;

CREATE TABLE foundation.tenant_purge_secret_snapshot (
  workflow_id text NOT NULL REFERENCES foundation.tenant_purge_workflow(workflow_id) ON DELETE RESTRICT,
  tenant_id text NOT NULL REFERENCES foundation.tenant(id) ON DELETE RESTRICT,
  owner_kind text NOT NULL CHECK(owner_kind IN ('CONFIG_NODE','THIRD_PARTY_MAPPING','PROVISIONING_RUNTIME','PROVISIONING_DATASOURCE_SOURCE')),
  owner_id text NOT NULL CHECK(length(btrim(owner_id)) BETWEEN 1 AND 200 AND owner_id=btrim(owner_id)),
  owner_slot text NOT NULL CHECK(length(btrim(owner_slot)) BETWEEN 1 AND 200 AND owner_slot=btrim(owner_slot)),
  source_provider_id text CHECK(source_provider_id IS NULL OR (length(btrim(source_provider_id)) BETWEEN 1 AND 200 AND source_provider_id=btrim(source_provider_id))),
  secret_ref text NOT NULL CHECK(length(btrim(secret_ref)) BETWEEN 1 AND 2048 AND secret_ref=btrim(secret_ref)),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workflow_id,owner_kind,owner_id,owner_slot),
  CHECK((owner_kind IN ('PROVISIONING_RUNTIME','PROVISIONING_DATASOURCE_SOURCE'))=(source_provider_id IS NOT NULL))
);
CREATE INDEX tenant_purge_secret_snapshot_tenant ON foundation.tenant_purge_secret_snapshot(tenant_id,workflow_id);

CREATE FUNCTION foundation.guard_tenant_purge_secret_snapshot() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF TG_OP='DELETE' AND NOT EXISTS (
    SELECT 1 FROM foundation.tenant_purge_workflow p
    JOIN foundation.security_freeze f ON f.tenant_id=p.tenant_id AND f.purge_workflow_id=p.workflow_id AND f.mode='ALL_FROZEN'
    WHERE current_setting('foundation.tenant_purge_cleanup',true)=OLD.workflow_id
      AND p.workflow_id=OLD.workflow_id AND p.tenant_id=OLD.tenant_id AND p.state='RUNNING' AND p.step='TOMBSTONE'
      AND NOT EXISTS (SELECT 1 FROM foundation.tenant_purge_step_receipt r WHERE r.workflow_id=p.workflow_id AND r.status<>'CONFIRMED')
  ) THEN
    RAISE EXCEPTION 'tenant purge secret snapshot can only be removed during finalization' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND ROW(NEW.workflow_id,NEW.tenant_id,NEW.owner_kind,NEW.owner_id,NEW.owner_slot,
      NEW.source_provider_id,NEW.secret_ref,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.workflow_id,OLD.tenant_id,OLD.owner_kind,OLD.owner_id,OLD.owner_slot,
      OLD.source_provider_id,OLD.secret_ref,OLD.created_at) THEN
    RAISE EXCEPTION 'tenant purge secret snapshot is immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END
$body$;
CREATE TRIGGER tenant_purge_secret_snapshot_immutable BEFORE UPDATE OR DELETE ON foundation.tenant_purge_secret_snapshot
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_tenant_purge_secret_snapshot();

CREATE FUNCTION foundation.guard_purging_tenant_control_plane() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE old_row jsonb; new_row jsonb; v_tenant_id text; v_tenant_state text; v_old_tenant_id text;
        v_old_tenant_state text; cleanup_workflow text; cleanup_authorized boolean := false;
        old_cleanup_authorized boolean := false; source_shared boolean := false;
BEGIN
  IF TG_OP<>'INSERT' THEN old_row:=to_jsonb(OLD); END IF;
  IF TG_OP<>'DELETE' THEN new_row:=to_jsonb(NEW); END IF;
  cleanup_workflow:=current_setting('foundation.tenant_purge_cleanup',true);

  IF TG_TABLE_NAME='tenant' THEN
    IF TG_OP='UPDATE' AND NEW.local_state='PURGING' AND OLD.local_state<>'PURGING' AND NOT EXISTS(
      SELECT 1 FROM foundation.tenant_purge_workflow p
      WHERE p.tenant_id=OLD.id AND p.expected_tenant_version=OLD.version
        AND p.state='PENDING' AND p.step='CHECK_CHILDREN' AND p.security_intent_id IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'tenant purge workflow is not ready to freeze the tenant' USING ERRCODE='23514';
    END IF;
    IF TG_OP='UPDATE' AND (OLD.local_state IN ('PURGING','PURGED') OR NEW.local_state='PURGED') THEN
      SELECT EXISTS(SELECT 1 FROM foundation.tenant_purge_workflow p
        JOIN foundation.security_freeze f ON f.tenant_id=p.tenant_id AND f.purge_workflow_id=p.workflow_id AND f.mode='ALL_FROZEN'
        WHERE p.workflow_id=cleanup_workflow AND p.tenant_id=OLD.id AND p.state='RUNNING' AND p.step='TOMBSTONE'
          AND NOT EXISTS(SELECT 1 FROM foundation.tenant_purge_step_receipt r WHERE r.workflow_id=p.workflow_id AND r.status<>'CONFIRMED'))
        INTO cleanup_authorized;
      IF NOT cleanup_authorized OR OLD.local_state<>'PURGING' OR NEW.local_state<>'PURGED' THEN
        RAISE EXCEPTION 'purged tenant is immutable' USING ERRCODE='23514';
      END IF;
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;

  IF TG_TABLE_NAME='access_grant' THEN
    v_tenant_id:=COALESCE(new_row->>'target_tenant_id',old_row->>'target_tenant_id');
    IF TG_OP='UPDATE' THEN
      v_old_tenant_id:=old_row->>'target_tenant_id';
      -- Lock both referenced tenants in a stable order before checking either state.
      PERFORM 1 FROM foundation.tenant
        WHERE id IN (v_old_tenant_id,v_tenant_id) ORDER BY id FOR SHARE;
    END IF;
  ELSIF TG_TABLE_NAME='administrator' THEN v_tenant_id:=COALESCE(new_row->>'scope_tenant_id',old_row->>'scope_tenant_id');
  ELSIF TG_TABLE_NAME='data_route' THEN
    SELECT b.tenant_id INTO v_tenant_id FROM foundation.datasource_binding b WHERE b.id=COALESCE(new_row->>'binding_id',old_row->>'binding_id');
  ELSIF TG_TABLE_NAME='config_node' THEN
    SELECT s.tenant_id INTO v_tenant_id FROM foundation.config_scope s WHERE s.id=COALESCE(new_row->>'scope_id',old_row->>'scope_id');
  ELSIF TG_TABLE_NAME='secret_binding' THEN
    IF COALESCE(new_row->>'owner_kind',old_row->>'owner_kind')='CONFIG_NODE' THEN
      SELECT s.tenant_id INTO v_tenant_id FROM foundation.config_node n JOIN foundation.config_scope s ON s.id=n.scope_id
        WHERE n.id=COALESCE(new_row->>'owner_id',old_row->>'owner_id');
    ELSIF COALESCE(new_row->>'owner_kind',old_row->>'owner_kind')='THIRD_PARTY_MAPPING' THEN
      SELECT m.tenant_id INTO v_tenant_id FROM foundation.third_party_tenant_mapping m
        WHERE m.id=COALESCE(new_row->>'owner_id',old_row->>'owner_id');
    ELSIF COALESCE(new_row->>'owner_kind',old_row->>'owner_kind')='DATASOURCE_SOURCE' THEN
      -- Datasource sources are global registry rows; a purge snapshot binds a source secret to the tenant using it.
      SELECT b.tenant_id INTO v_tenant_id
      FROM foundation.datasource_binding b JOIN foundation.data_route r ON r.binding_id=b.id
      JOIN foundation.tenant t ON t.id=b.tenant_id
      WHERE r.source_id=COALESCE(new_row->>'owner_id',old_row->>'owner_id')
        AND b.state='ACTIVE' AND t.local_state IN ('PURGING','PURGED')
      ORDER BY b.tenant_id LIMIT 1;
      IF v_tenant_id IS NOT NULL THEN
        SELECT EXISTS(
          SELECT 1 FROM foundation.datasource_binding b JOIN foundation.data_route r ON r.binding_id=b.id
          WHERE r.source_id=COALESCE(new_row->>'owner_id',old_row->>'owner_id')
            AND b.state='ACTIVE' AND b.tenant_id<>v_tenant_id
        ) INTO source_shared;
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME='config_scope' THEN v_tenant_id:=COALESCE(new_row->>'tenant_id',old_row->>'tenant_id');
  ELSE v_tenant_id:=COALESCE(new_row->>'tenant_id',old_row->>'tenant_id');
  END IF;
  IF v_tenant_id IS NULL THEN IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF; END IF;

  SELECT t.local_state INTO v_tenant_state FROM foundation.tenant t WHERE t.id=v_tenant_id FOR SHARE;
  IF v_tenant_state IN ('PURGING','PURGED') THEN
    SELECT EXISTS(SELECT 1 FROM foundation.tenant_purge_workflow p
      JOIN foundation.security_freeze f ON f.tenant_id=p.tenant_id AND f.purge_workflow_id=p.workflow_id AND f.mode='ALL_FROZEN'
      WHERE p.workflow_id=cleanup_workflow AND p.tenant_id=v_tenant_id AND p.state='RUNNING' AND p.step='TOMBSTONE'
        AND NOT EXISTS(SELECT 1 FROM foundation.tenant_purge_step_receipt r WHERE r.workflow_id=p.workflow_id AND r.status<>'CONFIRMED'))
      INTO cleanup_authorized;
    IF NOT cleanup_authorized OR (TG_TABLE_NAME='secret_binding'
      AND COALESCE(new_row->>'owner_kind',old_row->>'owner_kind')='DATASOURCE_SOURCE' AND source_shared) THEN
      RAISE EXCEPTION 'tenant control plane is frozen for purge' USING ERRCODE='23514';
    END IF;
  END IF;
  IF TG_TABLE_NAME='access_grant' AND v_old_tenant_id IS NOT NULL AND v_old_tenant_id<>v_tenant_id THEN
    SELECT t.local_state INTO v_old_tenant_state FROM foundation.tenant t WHERE t.id=v_old_tenant_id;
    IF v_old_tenant_state IN ('PURGING','PURGED') THEN
      SELECT EXISTS(SELECT 1 FROM foundation.tenant_purge_workflow p
        JOIN foundation.security_freeze f ON f.tenant_id=p.tenant_id AND f.purge_workflow_id=p.workflow_id AND f.mode='ALL_FROZEN'
        WHERE p.workflow_id=cleanup_workflow AND p.tenant_id=v_old_tenant_id AND p.state='RUNNING' AND p.step='TOMBSTONE'
          AND NOT EXISTS(SELECT 1 FROM foundation.tenant_purge_step_receipt r WHERE r.workflow_id=p.workflow_id AND r.status<>'CONFIRMED'))
        INTO old_cleanup_authorized;
      IF NOT old_cleanup_authorized THEN
        RAISE EXCEPTION 'tenant control plane is frozen for purge' USING ERRCODE='23514';
      END IF;
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END
$body$;

DO $body$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['membership','access_grant','administrator','config_scope','config_node',
    'third_party_tenant_mapping','datasource_binding','data_route','secret_binding'] LOOP
    EXECUTE format('CREATE TRIGGER guard_purging_tenant BEFORE INSERT OR UPDATE OR DELETE ON foundation.%I FOR EACH ROW EXECUTE FUNCTION foundation.guard_purging_tenant_control_plane()',table_name);
  END LOOP;
  EXECUTE 'CREATE TRIGGER guard_purging_tenant_update BEFORE UPDATE ON foundation.tenant
    FOR EACH ROW EXECUTE FUNCTION foundation.guard_purging_tenant_control_plane()';
END
$body$;

COMMIT;
