-- Apply this migration outside an explicit transaction block (required for CONCURRENTLY).
CREATE INDEX CONCURRENTLY administrator_scope_page
  ON foundation.administrator(scope_tenant_id, id)
  WHERE scope_type = 'SUBTREE';
