BEGIN;

-- Bind each isolation freeze to a migration owned by the same tenant.
-- migration_id remains nullable for tenant purge freezes.
ALTER TABLE foundation.isolation_migration
  ADD CONSTRAINT isolation_migration_tenant_id_id_key UNIQUE (tenant_id,id);

ALTER TABLE foundation.security_freeze
  DROP CONSTRAINT IF EXISTS security_freeze_migration_id_fkey;
ALTER TABLE foundation.security_freeze
  ADD CONSTRAINT security_freeze_migration_tenant_fk
  FOREIGN KEY (tenant_id,migration_id)
  REFERENCES foundation.isolation_migration(tenant_id,id) ON DELETE RESTRICT;

COMMIT;
