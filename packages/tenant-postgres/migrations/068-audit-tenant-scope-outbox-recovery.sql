CREATE OR REPLACE FUNCTION foundation.audit_tenant_scope_for(p_event_id text,p_aggregate_id text,p_action text)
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
   WHERE p_aggregate_id='session:'||s.id::text
  UNION
  SELECT t.id FROM foundation.outbox o
   JOIN foundation.tenant t ON t.id=o.payload->>'tenantId'
   WHERE o.event_id=p_event_id AND o.aggregate_id=p_aggregate_id AND o.type=p_action
     AND jsonb_typeof(o.payload->'tenantId')='string'
     AND ((p_aggregate_id LIKE 'datasource-binding:%' AND p_action IN (
            'module-route.binding.created','module-route.binding.updated','module-route.binding.disabled'))
       OR (p_aggregate_id LIKE 'third-mapping:%' AND p_action IN (
            'third-mapping.create','third-mapping.update','third-mapping.disable')));
$function$;

CREATE OR REPLACE FUNCTION foundation.capture_audit_tenant_scope() RETURNS trigger LANGUAGE plpgsql AS $trigger$
BEGIN
  INSERT INTO foundation.audit_tenant_scope(tenant_id,event_id)
  SELECT scope.tenant_id,NEW.event_id
    FROM foundation.audit_tenant_scope_for(NEW.event_id,NEW.aggregate_id,NEW.action) scope
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END
$trigger$;

CREATE FUNCTION foundation.capture_outbox_audit_tenant_scope() RETURNS trigger LANGUAGE plpgsql AS $trigger$
BEGIN
  INSERT INTO foundation.audit_tenant_scope(tenant_id,event_id)
  SELECT scope.tenant_id,NEW.event_id
    FROM foundation.audit a
    CROSS JOIN LATERAL foundation.audit_tenant_scope_for(NEW.event_id,NEW.aggregate_id,a.action) scope
   WHERE a.event_id=NEW.event_id AND a.aggregate_id=NEW.aggregate_id
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END
$trigger$;
CREATE TRIGGER outbox_audit_tenant_scope_capture AFTER INSERT ON foundation.outbox
  FOR EACH ROW EXECUTE FUNCTION foundation.capture_outbox_audit_tenant_scope();

\n