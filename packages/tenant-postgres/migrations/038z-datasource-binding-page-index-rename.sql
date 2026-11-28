-- Standalone statement: restore the stable index name after the old index is removed.
ALTER INDEX foundation.datasource_binding_tenant_id_id_v2 RENAME TO datasource_binding_tenant_id_id_idx;
