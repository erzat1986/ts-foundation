CREATE TABLE foundation.datasource_binding (
  id text PRIMARY KEY CHECK (length(btrim(id)) BETWEEN 1 AND 128 AND id=btrim(id)),
  tenant_id text NOT NULL REFERENCES foundation.tenant(id),
  module_id text NOT NULL CHECK (length(btrim(module_id)) BETWEEN 1 AND 128 AND module_id=btrim(module_id)),
  module_category text GENERATED ALWAYS AS ('MODULE'::text) STORED,
  alias text NOT NULL CHECK (length(btrim(alias)) BETWEEN 1 AND 128 AND alias=btrim(alias)),
  source_id text CHECK (source_id IS NULL OR (length(btrim(source_id)) BETWEEN 1 AND 128 AND source_id=btrim(source_id))),
  datasource_category text GENERATED ALWAYS AS ('DATASOURCE'::text) STORED,
  fallback_order text NOT NULL CHECK (fallback_order IN ('TENANT_FIRST','MODULE_FIRST')),
  is_default boolean NOT NULL,
  build_state integer,
  state text NOT NULL CHECK (state IN ('ACTIVE','INACTIVE','DELETED')),
  version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  pool_policy_override jsonb,
  CONSTRAINT datasource_binding_tenant_module_alias_uq UNIQUE (tenant_id,module_id,alias),
  CONSTRAINT datasource_binding_module_fk FOREIGN KEY (module_category,module_id)
    REFERENCES foundation.registry_node(category,id),
  CONSTRAINT datasource_binding_source_fk FOREIGN KEY (datasource_category,source_id)
    REFERENCES foundation.registry_node(category,id),
  CHECK (foundation.valid_registry_pool_policy(pool_policy_override))
);
CREATE INDEX datasource_binding_tenant_fallback_idx
  ON foundation.datasource_binding(tenant_id,alias) WHERE state='ACTIVE' AND is_default;
CREATE INDEX datasource_binding_module_fallback_idx
  ON foundation.datasource_binding(module_id,alias) WHERE state='ACTIVE' AND is_default;

CREATE FUNCTION foundation.guard_datasource_binding_targets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'datasource binding id is immutable' USING ERRCODE='23514';
  END IF;
  -- 与平台注册树服务固定使用 MODULE → DATASOURCE 顺序，避免交叉写入死锁。
  PERFORM 1 FROM foundation.registry_tree WHERE category='MODULE' FOR UPDATE;
  PERFORM 1 FROM foundation.registry_tree WHERE category='DATASOURCE' FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM foundation.registry_node WHERE category='MODULE' AND id=NEW.module_id AND state='ACTIVE') THEN
    RAISE EXCEPTION 'datasource binding module must be active' USING ERRCODE='23514';
  END IF;
  IF NEW.source_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM foundation.registry_node WHERE category='DATASOURCE' AND id=NEW.source_id AND node_type='SOURCE' AND state='ACTIVE'
  ) THEN
    RAISE EXCEPTION 'datasource binding source must be active' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER datasource_binding_target_guard BEFORE INSERT OR UPDATE ON foundation.datasource_binding
FOR EACH ROW EXECUTE FUNCTION foundation.guard_datasource_binding_targets();

CREATE FUNCTION foundation.sync_datasource_binding_references() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM foundation.registry_reference
  WHERE reference_id=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END
    AND reference_type IN ('datasource-binding-module','datasource-binding-source');
  IF TG_OP <> 'DELETE' AND NEW.state='ACTIVE' THEN
    INSERT INTO foundation.registry_reference(category,node_id,reference_type,reference_id)
      VALUES('MODULE',NEW.module_id,'datasource-binding-module',NEW.id);
    IF NEW.source_id IS NOT NULL THEN
      INSERT INTO foundation.registry_reference(category,node_id,reference_type,reference_id)
        VALUES('DATASOURCE',NEW.source_id,'datasource-binding-source',NEW.id);
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER datasource_binding_reference_sync AFTER INSERT OR UPDATE OR DELETE ON foundation.datasource_binding
FOR EACH ROW EXECUTE FUNCTION foundation.sync_datasource_binding_references();
