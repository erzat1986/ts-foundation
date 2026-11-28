CREATE TABLE foundation.secret_binding (
  owner_kind text NOT NULL CHECK(owner_kind IN ('THIRD_PARTY_MAPPING','DATASOURCE_SOURCE')),
  owner_id text NOT NULL CHECK(length(btrim(owner_id)) BETWEEN 1 AND 128 AND owner_id=btrim(owner_id)),
  owner_slot text NOT NULL CHECK(length(btrim(owner_slot)) BETWEEN 1 AND 128 AND owner_slot=btrim(owner_slot)),
  secret_ref text NOT NULL CHECK(length(btrim(secret_ref)) BETWEEN 1 AND 2048 AND secret_ref=btrim(secret_ref)),
  owner_version bigint NOT NULL CHECK(owner_version>0),
  PRIMARY KEY(owner_kind,owner_id,owner_slot)
);

CREATE FUNCTION foundation.guard_secret_binding_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_version bigint;
DECLARE owner_state text;
BEGIN
  -- Nested owner_version synchronization is performed by this trigger itself.
  IF pg_trigger_depth()>1 THEN IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF; END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.owner_kind='THIRD_PARTY_MAPPING' THEN
      SELECT version,state INTO current_version,owner_state FROM foundation.third_party_tenant_mapping WHERE id=NEW.owner_id FOR UPDATE;
    ELSE
      SELECT version,state INTO current_version,owner_state FROM foundation.registry_node WHERE category='DATASOURCE' AND id=NEW.owner_id AND node_type='SOURCE' FOR UPDATE;
    END IF;
    IF NOT FOUND OR owner_state<>'ACTIVE' OR current_version<>NEW.owner_version THEN
      RAISE EXCEPTION 'secret binding owner version/state conflict' USING ERRCODE='23514';
    END IF;
    IF NEW.owner_kind='THIRD_PARTY_MAPPING' THEN
      UPDATE foundation.third_party_tenant_mapping SET version=version+1 WHERE id=NEW.owner_id;
    ELSE
      UPDATE foundation.registry_node SET version=version+1,secret_configured=true WHERE category='DATASOURCE' AND id=NEW.owner_id;
    END IF;
    NEW.owner_version:=current_version+1;
    UPDATE foundation.secret_binding SET owner_version=current_version+1 WHERE owner_kind=NEW.owner_kind AND owner_id=NEW.owner_id;
    RETURN NEW;
  END IF;

  IF TG_OP='UPDATE' THEN
    IF NEW.owner_kind<>OLD.owner_kind OR NEW.owner_id<>OLD.owner_id OR NEW.owner_slot<>OLD.owner_slot THEN
      RAISE EXCEPTION 'secret binding owner is immutable' USING ERRCODE='23514';
    END IF;
  END IF;
  IF OLD.owner_kind='THIRD_PARTY_MAPPING' THEN
    SELECT version,state INTO current_version,owner_state FROM foundation.third_party_tenant_mapping WHERE id=OLD.owner_id FOR UPDATE;
  ELSE
    SELECT version,state INTO current_version,owner_state FROM foundation.registry_node WHERE category='DATASOURCE' AND id=OLD.owner_id AND node_type='SOURCE' FOR UPDATE;
  END IF;
  IF NOT FOUND OR current_version<>OLD.owner_version OR (TG_OP<>'DELETE' AND owner_state<>'ACTIVE') THEN
    RAISE EXCEPTION 'secret binding owner version/state conflict' USING ERRCODE='23514';
  END IF;
  IF OLD.owner_kind='THIRD_PARTY_MAPPING' THEN
    UPDATE foundation.third_party_tenant_mapping SET version=version+1 WHERE id=OLD.owner_id;
  ELSE
    UPDATE foundation.registry_node SET version=version+1,secret_configured=(TG_OP='UPDATE' OR EXISTS(
      SELECT 1 FROM foundation.secret_binding b WHERE b.owner_kind=OLD.owner_kind AND b.owner_id=OLD.owner_id AND b.owner_slot<>OLD.owner_slot
    )) WHERE category='DATASOURCE' AND id=OLD.owner_id;
  END IF;
  UPDATE foundation.secret_binding SET owner_version=current_version+1 WHERE owner_kind=OLD.owner_kind AND owner_id=OLD.owner_id AND owner_slot<>OLD.owner_slot;
  IF TG_OP='UPDATE' THEN NEW.owner_version:=current_version+1; RETURN NEW; END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER secret_binding_owner_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.secret_binding
FOR EACH ROW EXECUTE FUNCTION foundation.guard_secret_binding_owner();

CREATE FUNCTION foundation.sync_secret_binding_owner_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Binding自身推进owner版本时，guard_secret_binding_owner已同步其余槽位；仅处理外部metadata版本变更。
  IF pg_trigger_depth()>1 OR NEW.version IS NOT DISTINCT FROM OLD.version THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='third_party_tenant_mapping' THEN
    UPDATE foundation.secret_binding SET owner_version=NEW.version
      WHERE owner_kind='THIRD_PARTY_MAPPING' AND owner_id=NEW.id;
  ELSIF NEW.category='DATASOURCE' AND NEW.node_type='SOURCE' THEN
    UPDATE foundation.secret_binding SET owner_version=NEW.version
      WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=NEW.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER third_mapping_secret_version_sync AFTER UPDATE OF version ON foundation.third_party_tenant_mapping
FOR EACH ROW EXECUTE FUNCTION foundation.sync_secret_binding_owner_version();
CREATE TRIGGER datasource_secret_version_sync AFTER UPDATE OF version ON foundation.registry_node
FOR EACH ROW EXECUTE FUNCTION foundation.sync_secret_binding_owner_version();
