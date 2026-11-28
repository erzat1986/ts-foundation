DO $migration$
DECLARE
  resource_check text;
BEGIN
  SELECT conname INTO resource_check
  FROM pg_constraint
  WHERE conrelid='foundation.registry_node'::regclass
    AND contype='c'
    AND position('RESOURCE' IN pg_get_constraintdef(oid)) > 0
    AND position('code IS NULL' IN pg_get_constraintdef(oid)) > 0;
  IF resource_check IS NULL THEN
    RAISE EXCEPTION 'registry resource constraint was not found';
  END IF;
  EXECUTE format('ALTER TABLE foundation.registry_node DROP CONSTRAINT %I',resource_check);
END
$migration$;

ALTER TABLE foundation.registry_node
  ADD CONSTRAINT registry_resource_fields_check CHECK (
    category <> 'RESOURCE' OR (
      node_type IS NULL AND service_name IS NULL AND adapter_type IS NULL
      AND pool_policy IS NULL AND secret_configured IS NULL
      AND (code IS NULL OR (length(btrim(code)) BETWEEN 1 AND 500 AND code=btrim(code)))
    )
  );
