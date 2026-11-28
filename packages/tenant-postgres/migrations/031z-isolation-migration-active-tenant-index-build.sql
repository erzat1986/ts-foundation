-- Build the replacement while the prior unique index remains valid.
CREATE UNIQUE INDEX CONCURRENTLY isolation_migration_one_active_per_tenant_v2
  ON foundation.isolation_migration(tenant_id)
  WHERE state NOT IN ('COMPLETE','ROLLED_BACK');
