BEGIN;

CREATE TABLE foundation.isolation_migration_copy_receipt (
  migration_id text NOT NULL REFERENCES foundation.isolation_migration(id) ON DELETE RESTRICT,
  dataset_id text NOT NULL CHECK (length(dataset_id) BETWEEN 1 AND 128 AND btrim(dataset_id)=dataset_id),
  operation_key text NOT NULL UNIQUE CHECK (length(operation_key) BETWEEN 1 AND 512 AND btrim(operation_key)=operation_key),
  receipt_reference text NOT NULL CHECK (length(receipt_reference) BETWEEN 1 AND 512 AND btrim(receipt_reference)=receipt_reference),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (migration_id,dataset_id)
);

COMMIT;
