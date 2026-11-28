ALTER TABLE foundation.secret_binding DROP CONSTRAINT IF EXISTS secret_binding_owner_kind_check;
ALTER TABLE foundation.secret_binding ADD CONSTRAINT secret_binding_owner_kind_check
  CHECK(owner_kind IN ('THIRD_PARTY_MAPPING','DATASOURCE_SOURCE','CONFIG_NODE'));
ALTER TABLE foundation.secret_binding ADD CONSTRAINT config_secret_binding_slot_check
  CHECK(owner_kind<>'CONFIG_NODE' OR owner_slot='value');
ALTER TABLE foundation.config_node ADD COLUMN secret_configured boolean NOT NULL DEFAULT false;
ALTER TABLE foundation.config_node ADD CONSTRAINT config_node_secret_flag_check
  CHECK(node_type='VALUE' OR secret_configured=false);

CREATE OR REPLACE FUNCTION foundation.guard_secret_binding_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_version bigint;
DECLARE owner_state text;
BEGIN
  -- owner_version同步触发器由本触发器内部调用，不再重复推进版本。
  IF pg_trigger_depth()>1 THEN IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF; END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.owner_kind='THIRD_PARTY_MAPPING' THEN
      SELECT version,state INTO current_version,owner_state FROM foundation.third_party_tenant_mapping WHERE id=NEW.owner_id FOR UPDATE;
    ELSIF NEW.owner_kind='DATASOURCE_SOURCE' THEN
      SELECT version,state INTO current_version,owner_state FROM foundation.registry_node WHERE category='DATASOURCE' AND id=NEW.owner_id AND node_type='SOURCE' FOR UPDATE;
    ELSE
      SELECT version,state INTO current_version,owner_state FROM foundation.config_node WHERE id=NEW.owner_id AND node_type='VALUE' FOR UPDATE;
    END IF;
    IF NOT FOUND OR owner_state<>'ACTIVE' OR current_version<>NEW.owner_version THEN
      RAISE EXCEPTION 'secret binding owner version/state conflict' USING ERRCODE='23514';
    END IF;
    IF NEW.owner_kind='THIRD_PARTY_MAPPING' THEN
      UPDATE foundation.third_party_tenant_mapping SET version=version+1 WHERE id=NEW.owner_id;
    ELSIF NEW.owner_kind='DATASOURCE_SOURCE' THEN
      UPDATE foundation.registry_node SET version=version+1,secret_configured=true WHERE category='DATASOURCE' AND id=NEW.owner_id;
    ELSE
      UPDATE foundation.config_node SET version=version+1,secret_configured=true WHERE id=NEW.owner_id;
    END IF;
    NEW.owner_version:=current_version+1;
    UPDATE foundation.secret_binding SET owner_version=current_version+1 WHERE owner_kind=NEW.owner_kind AND owner_id=NEW.owner_id;
    RETURN NEW;
  END IF;

  IF TG_OP='UPDATE' AND (NEW.owner_kind<>OLD.owner_kind OR NEW.owner_id<>OLD.owner_id OR NEW.owner_slot<>OLD.owner_slot) THEN
    RAISE EXCEPTION 'secret binding owner is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.owner_kind='THIRD_PARTY_MAPPING' THEN
    SELECT version,state INTO current_version,owner_state FROM foundation.third_party_tenant_mapping WHERE id=OLD.owner_id FOR UPDATE;
  ELSIF OLD.owner_kind='DATASOURCE_SOURCE' THEN
    SELECT version,state INTO current_version,owner_state FROM foundation.registry_node WHERE category='DATASOURCE' AND id=OLD.owner_id AND node_type='SOURCE' FOR UPDATE;
  ELSE
    SELECT version,state INTO current_version,owner_state FROM foundation.config_node WHERE id=OLD.owner_id AND node_type='VALUE' FOR UPDATE;
  END IF;
  IF NOT FOUND OR current_version<>OLD.owner_version OR (TG_OP<>'DELETE' AND owner_state<>'ACTIVE') THEN
    RAISE EXCEPTION 'secret binding owner version/state conflict' USING ERRCODE='23514';
  END IF;
  IF OLD.owner_kind='THIRD_PARTY_MAPPING' THEN
    UPDATE foundation.third_party_tenant_mapping SET version=version+1 WHERE id=OLD.owner_id;
  ELSIF OLD.owner_kind='DATASOURCE_SOURCE' THEN
    UPDATE foundation.registry_node SET version=version+1,secret_configured=(TG_OP='UPDATE' OR EXISTS(
      SELECT 1 FROM foundation.secret_binding b WHERE b.owner_kind=OLD.owner_kind AND b.owner_id=OLD.owner_id AND b.owner_slot<>OLD.owner_slot
    )) WHERE category='DATASOURCE' AND id=OLD.owner_id;
  ELSE
    UPDATE foundation.config_node SET version=version+1,secret_configured=(TG_OP='UPDATE') WHERE id=OLD.owner_id;
  END IF;
  UPDATE foundation.secret_binding SET owner_version=current_version+1 WHERE owner_kind=OLD.owner_kind AND owner_id=OLD.owner_id AND owner_slot<>OLD.owner_slot;
  IF TG_OP='UPDATE' THEN NEW.owner_version:=current_version+1; RETURN NEW; END IF;
  RETURN OLD;
END $$;

CREATE OR REPLACE FUNCTION foundation.sync_secret_binding_owner_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Binding自身推进owner版本时，guard_secret_binding_owner已同步其余槽位；仅处理外部metadata版本变更。
  IF pg_trigger_depth()>1 OR NEW.version IS NOT DISTINCT FROM OLD.version THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='third_party_tenant_mapping' THEN
    UPDATE foundation.secret_binding SET owner_version=NEW.version
      WHERE owner_kind='THIRD_PARTY_MAPPING' AND owner_id=NEW.id;
  ELSIF TG_TABLE_NAME='config_node' AND NEW.node_type='VALUE' THEN
    UPDATE foundation.secret_binding SET owner_version=NEW.version
      WHERE owner_kind='CONFIG_NODE' AND owner_id=NEW.id;
  ELSIF TG_TABLE_NAME='registry_node' THEN
    IF NEW.category='DATASOURCE' AND NEW.node_type='SOURCE' THEN
      UPDATE foundation.secret_binding SET owner_version=NEW.version
        WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=NEW.id;
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER config_node_secret_version_sync AFTER UPDATE OF version ON foundation.config_node
FOR EACH ROW EXECUTE FUNCTION foundation.sync_secret_binding_owner_version();
