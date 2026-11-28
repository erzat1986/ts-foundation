CREATE INDEX CONCURRENTLY tenant_parent_tree
  ON foundation.tenant(parent_id, id)
  WHERE parent_id IS NOT NULL;
