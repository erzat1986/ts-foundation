-- Preserve the populated legacy index until its non-blocking replacement is valid.
DROP INDEX CONCURRENTLY IF EXISTS foundation.isolation_migration_recovery;
