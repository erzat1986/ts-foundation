CREATE INDEX CONCURRENTLY tenant_closure_subtree_page
  ON foundation.tenant_closure(ancestor_id, depth, descendant_id);
