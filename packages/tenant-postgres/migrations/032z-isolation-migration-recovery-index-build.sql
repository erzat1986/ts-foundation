-- Run as a standalone statement; CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
CREATE INDEX CONCURRENTLY isolation_migration_recovery_v2
  ON foundation.isolation_migration(state,lease_until,created_at)
  WHERE state NOT IN ('COMPLETE','ROLLED_BACK');
