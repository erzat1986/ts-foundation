-- Standalone statement: drop the old index only after the concurrent replacement has completed.
DROP INDEX CONCURRENTLY IF EXISTS foundation.datasource_binding_tenant_id_id_idx;
