INSERT INTO foundation.audit_tenant_scope(tenant_id,event_id)
SELECT scope.tenant_id,a.event_id
FROM foundation.audit a
CROSS JOIN LATERAL foundation.audit_tenant_scope_for(a.event_id,a.aggregate_id,a.action) scope
WHERE NOT EXISTS (SELECT 1 FROM foundation.audit_tenant_scope s WHERE s.event_id=a.event_id AND s.tenant_id=scope.tenant_id)
ON CONFLICT DO NOTHING;
