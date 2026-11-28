BEGIN;

ALTER TABLE foundation.isolation_migration DROP CONSTRAINT isolation_migration_state_check;
ALTER TABLE foundation.isolation_migration ADD CONSTRAINT isolation_migration_state_check CHECK (state IN (
  'REQUESTED','WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED',
  'VERIFYING_TARGET','UNFREEZING','COMPLETE','ROLLBACK_COPYING',
  'ROLLBACK_VERIFYING','ROLLBACK_RESTORING','ROLLED_BACK','BLOCKED_AUTH','UNKNOWN','FAILED'
));

ALTER TABLE foundation.isolation_migration DROP CONSTRAINT isolation_migration_resume_state_check;
ALTER TABLE foundation.isolation_migration ADD CONSTRAINT isolation_migration_resume_state_check CHECK (resume_state IN (
  'REQUESTED','WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED',
  'VERIFYING_TARGET','UNFREEZING','ROLLBACK_COPYING',
  'ROLLBACK_VERIFYING','ROLLBACK_RESTORING'
));

DO $body$
DECLARE item record;
BEGIN
  FOR item IN SELECT conname FROM pg_constraint
    WHERE conrelid='foundation.isolation_migration'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%resume_state%'
      AND pg_get_constraintdef(oid) ~ '(^|[^a-z_])state([^a-z_]|$)'
  LOOP
    EXECUTE format('ALTER TABLE foundation.isolation_migration DROP CONSTRAINT %I',item.conname);
  END LOOP;
END
$body$;

ALTER TABLE foundation.isolation_migration ADD CONSTRAINT isolation_migration_state_resume_check
  CHECK ((state IN ('BLOCKED_AUTH','UNKNOWN','FAILED')) = (resume_state IS NOT NULL));

CREATE TABLE foundation.isolation_migration_rollback_receipt (
  migration_id text NOT NULL REFERENCES foundation.isolation_migration(id) ON DELETE RESTRICT,
  dataset_id text NOT NULL CHECK (length(dataset_id) BETWEEN 1 AND 128 AND btrim(dataset_id)=dataset_id),
  operation_key text NOT NULL UNIQUE CHECK (length(operation_key) BETWEEN 1 AND 512 AND btrim(operation_key)=operation_key),
  receipt_reference text NOT NULL CHECK (length(receipt_reference) BETWEEN 1 AND 512 AND btrim(receipt_reference)=receipt_reference),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (migration_id,dataset_id)
);

COMMIT;
