-- Standalone statement: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
-- Keep the existing page index until the replacement is valid.
CREATE INDEX CONCURRENTLY datasource_binding_tenant_id_id_v2
  ON foundation.datasource_binding(tenant_id,id);
