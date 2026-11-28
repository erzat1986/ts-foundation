-- Keep the prior unique index until the concurrent replacement is valid.
DROP INDEX CONCURRENTLY IF EXISTS foundation.isolation_migration_one_active_per_tenant;
