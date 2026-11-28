CREATE SCHEMA IF NOT EXISTS foundation_data;

CREATE TABLE IF NOT EXISTS foundation_data.example_order (
  tenant_id text NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  payload jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

ALTER TABLE foundation_data.example_order ENABLE ROW LEVEL SECURITY;
ALTER TABLE foundation_data.example_order FORCE ROW LEVEL SECURITY;

DO $policy$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname='foundation_data' AND tablename='example_order' AND policyname='example_order_tenant_scope') THEN
    CREATE POLICY example_order_tenant_scope ON foundation_data.example_order
      USING (tenant_id = NULLIF(current_setting('foundation.tenant_id', true), ''))
      WITH CHECK (tenant_id = NULLIF(current_setting('foundation.tenant_id', true), ''));
  END IF;
END
$policy$;

CREATE TABLE IF NOT EXISTS foundation_data.example_file (
  tenant_id text NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  media_type text NOT NULL CHECK (length(media_type) BETWEEN 1 AND 128),
  byte_size bigint NOT NULL CHECK (byte_size BETWEEN 0 AND 9007199254740991),
  storage_key text NOT NULL CHECK (length(storage_key) BETWEEN 1 AND 512),
  PRIMARY KEY (tenant_id, id)
);

ALTER TABLE foundation_data.example_file ENABLE ROW LEVEL SECURITY;
ALTER TABLE foundation_data.example_file FORCE ROW LEVEL SECURITY;

DO $policy$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname='foundation_data' AND tablename='example_file' AND policyname='example_file_tenant_scope') THEN
    CREATE POLICY example_file_tenant_scope ON foundation_data.example_file
      USING (tenant_id = NULLIF(current_setting('foundation.tenant_id', true), ''))
      WITH CHECK (tenant_id = NULLIF(current_setting('foundation.tenant_id', true), ''));
  END IF;
END
$policy$;

-- 将 SELECT 权限授予运行时专用角色；不得向此角色授予表所有权、SUPERUSER 或 BYPASSRLS。
