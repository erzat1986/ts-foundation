ALTER TABLE foundation.isolation_migration
  ALTER COLUMN request_id SET NOT NULL,
  ADD CONSTRAINT isolation_migration_request_id_check CHECK (length(request_id) BETWEEN 1 AND 200 AND request_id= btrim(request_id));
