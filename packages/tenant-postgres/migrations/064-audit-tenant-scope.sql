-- Audit ownership survives deletion of current aggregate rows during tenant purge.
-- The scope index stores only tenant/event identifiers; event content remains in audit.
CREATE TABLE foundation.audit_tenant_scope (
  tenant_id text NOT NULL REFERENCES foundation.tenant(id) ON DELETE RESTRICT,
  event_id text NOT NULL REFERENCES foundation.audit(event_id) ON DELETE CASCADE,
  PRIMARY KEY (tenant_id,event_id)
);
CREATE INDEX audit_tenant_scope_event ON foundation.audit_tenant_scope(event_id);

CREATE FUNCTION foundation.audit_tenant_scope_for(p_aggregate_id text,p_action text)
RETURNS TABLE(tenant_id text) LANGUAGE SQL STABLE AS $function$
  SELECT t.id FROM foundation.tenant t
   WHERE p_aggregate_id='tenant:'||t.id
      OR (p_aggregate_id=t.id AND p_action='tenant.provision.complete')
  UNION
  SELECT w.tenant_id FROM foundation.workflow w WHERE w.id=p_aggregate_id
  UNION
  SELECT m.tenant_id FROM foundation.membership m
   WHERE p_aggregate_id='membership:'||m.tenant_id||':'||m.subject_id
  UNION
  SELECT t.id FROM foundation.tenant t
   WHERE p_aggregate_id='config:tenant:'||t.id
  UNION
  SELECT b.tenant_id FROM foundation.datasource_binding b
   WHERE p_aggregate_id='datasource-binding:'||b.id
  UNION
  SELECT m.tenant_id FROM foundation.isolation_migration m WHERE m.id=p_aggregate_id
  UNION
  SELECT m.tenant_id FROM foundation.third_party_tenant_mapping m
   WHERE p_aggregate_id='third-mapping:'||m.tenant_id||':'||m.system_code
  UNION
  SELECT g.target_tenant_id FROM foundation.access_grant g WHERE p_aggregate_id='grant:'||g.id
  UNION
  SELECT c.descendant_id FROM foundation.administrator a
   JOIN foundation.tenant_closure c ON c.ancestor_id=a.scope_tenant_id
   WHERE p_aggregate_id=a.id AND a.scope_type='SUBTREE'
  UNION
  SELECT m.tenant_id FROM foundation.identity_subject s
   JOIN foundation.membership m ON m.subject_id=s.id
   WHERE p_aggregate_id='identity:'||s.id
  UNION
  SELECT m.tenant_id FROM foundation.identity_session s
   JOIN foundation.membership m ON m.subject_id=s.subject_id
   WHERE p_aggregate_id='session:'||s.id::text;
$function$;

CREATE FUNCTION foundation.capture_audit_tenant_scope() RETURNS trigger LANGUAGE plpgsql AS $trigger$
BEGIN
  INSERT INTO foundation.audit_tenant_scope(tenant_id,event_id)
  SELECT scope.tenant_id,NEW.event_id
    FROM foundation.audit_tenant_scope_for(NEW.aggregate_id,NEW.action) scope
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END
$trigger$;
CREATE TRIGGER audit_tenant_scope_capture AFTER INSERT ON foundation.audit
  FOR EACH ROW EXECUTE FUNCTION foundation.capture_audit_tenant_scope();

-- Install the trigger before backfill so concurrent inserts are either captured
-- by it or included here. The unique key makes the overlap harmless.
INSERT INTO foundation.audit_tenant_scope(tenant_id,event_id)
SELECT scope.tenant_id,a.event_id
  FROM foundation.audit a
  CROSS JOIN LATERAL foundation.audit_tenant_scope_for(a.aggregate_id,a.action) scope
ON CONFLICT DO NOTHING;
