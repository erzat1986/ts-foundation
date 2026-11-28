-- Secret bindings refer to VALUE/SOURCE owners. Keep those identities stable
-- until the binding is removed through its audited owner lifecycle.
CREATE FUNCTION foundation.guard_secret_owner_type_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='config_node'
    AND OLD.node_type='VALUE' AND NEW.node_type IS DISTINCT FROM OLD.node_type
    AND EXISTS (SELECT 1 FROM foundation.secret_binding
      WHERE owner_kind='CONFIG_NODE' AND owner_id=OLD.id) THEN
    RAISE EXCEPTION 'config node with secret binding cannot change type' USING ERRCODE='23514';
  END IF;

  IF TG_TABLE_NAME='registry_node'
    AND OLD.category='DATASOURCE' AND OLD.node_type='SOURCE'
    AND NEW.node_type IS DISTINCT FROM OLD.node_type
    AND EXISTS (SELECT 1 FROM foundation.secret_binding
      WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=OLD.id) THEN
    RAISE EXCEPTION 'datasource source with secret binding cannot change type' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER config_secret_owner_type_transition_guard
  BEFORE UPDATE OF node_type ON foundation.config_node
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_secret_owner_type_transition();

CREATE TRIGGER datasource_secret_owner_type_transition_guard
  BEFORE UPDATE OF node_type ON foundation.registry_node
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_secret_owner_type_transition();
