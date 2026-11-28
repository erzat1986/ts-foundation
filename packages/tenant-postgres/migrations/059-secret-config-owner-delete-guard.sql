CREATE OR REPLACE FUNCTION foundation.guard_secret_owner_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='third_party_tenant_mapping' THEN
    IF EXISTS (SELECT 1 FROM foundation.secret_binding
      WHERE owner_kind='THIRD_PARTY_MAPPING' AND owner_id=OLD.id) THEN
      RAISE EXCEPTION 'secret binding owner cannot be deleted while bindings exist' USING ERRCODE='23503';
    END IF;
  ELSIF TG_TABLE_NAME='registry_node' THEN
    IF OLD.category='DATASOURCE' AND OLD.node_type='SOURCE' AND EXISTS (SELECT 1 FROM foundation.secret_binding
      WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=OLD.id) THEN
      RAISE EXCEPTION 'secret binding owner cannot be deleted while bindings exist' USING ERRCODE='23503';
    END IF;
  ELSIF TG_TABLE_NAME='config_node' AND OLD.node_type='VALUE' THEN
    IF EXISTS (SELECT 1 FROM foundation.secret_binding
      WHERE owner_kind='CONFIG_NODE' AND owner_id=OLD.id) THEN
      RAISE EXCEPTION 'secret binding owner cannot be deleted while bindings exist' USING ERRCODE='23503';
    END IF;
  END IF;
  RETURN OLD;
END $$;

CREATE TRIGGER config_node_secret_owner_delete_guard
  BEFORE DELETE ON foundation.config_node
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_secret_owner_delete();
