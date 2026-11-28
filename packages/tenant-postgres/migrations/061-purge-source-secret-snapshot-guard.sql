BEGIN;

-- Source IDs are global registry entries. Keep the purge snapshot as the
-- tenant association even if a route or binding was already made inactive.
CREATE FUNCTION foundation.guard_purge_snapshot_source_secret() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE
  source_owner_id text;
  v_tenant_id text;
  cleanup_workflow text;
  cleanup_authorized boolean := false;
  source_shared boolean := false;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.owner_kind<>'DATASOURCE_SOURCE' THEN RETURN OLD; END IF;
    source_owner_id:=OLD.owner_id;
  ELSE
    IF NEW.owner_kind<>'DATASOURCE_SOURCE' THEN RETURN NEW; END IF;
    source_owner_id:=NEW.owner_id;
  END IF;

  SELECT s.tenant_id INTO v_tenant_id
  FROM foundation.tenant_purge_secret_snapshot s
  JOIN foundation.tenant t ON t.id=s.tenant_id
  WHERE s.owner_kind='PROVISIONING_DATASOURCE_SOURCE' AND s.owner_id=source_owner_id
    AND t.local_state IN ('PURGING','PURGED')
  ORDER BY s.tenant_id LIMIT 1;
  IF v_tenant_id IS NULL THEN
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;

  cleanup_workflow:=current_setting('foundation.tenant_purge_cleanup',true);
  SELECT EXISTS(
    SELECT 1 FROM foundation.tenant_purge_workflow p
    JOIN foundation.security_freeze f ON f.tenant_id=p.tenant_id
      AND f.purge_workflow_id=p.workflow_id AND f.mode='ALL_FROZEN'
    WHERE p.workflow_id=cleanup_workflow AND p.tenant_id=v_tenant_id
      AND p.state='RUNNING' AND p.step='TOMBSTONE'
      AND NOT EXISTS(SELECT 1 FROM foundation.tenant_purge_step_receipt r
        WHERE r.workflow_id=p.workflow_id AND r.status<>'CONFIRMED')
  ) INTO cleanup_authorized;
  SELECT EXISTS(
    SELECT 1 FROM foundation.datasource_binding b
    JOIN foundation.data_route r ON r.binding_id=b.id
    WHERE r.source_id=source_owner_id AND b.state='ACTIVE' AND b.tenant_id<>v_tenant_id
  ) INTO source_shared;

  IF TG_OP='DELETE' AND cleanup_authorized AND NOT source_shared THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'tenant control plane is frozen for purge' USING ERRCODE='23514';
END
$body$;

CREATE TRIGGER guard_purge_snapshot_source_secret
  BEFORE INSERT OR UPDATE OR DELETE ON foundation.secret_binding
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_purge_snapshot_source_secret();

COMMIT;
