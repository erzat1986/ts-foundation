-- Standalone statement: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
CREATE INDEX CONCURRENTLY datasource_binding_tenant_module_alias_id_page_idx
  ON foundation.datasource_binding(tenant_id,module_id COLLATE "C",alias COLLATE "C",id COLLATE "C")
  WHERE state <> 'DELETED';
