-- 即使受控维护SQL直接改节点，也递增scope版本以废弃解析缓存。
CREATE FUNCTION foundation.bump_config_scope_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
   UPDATE foundation.config_scope SET version=version+1 WHERE id=NEW.scope_id;
 ELSIF TG_OP='DELETE' THEN
   UPDATE foundation.config_scope SET version=version+1 WHERE id=OLD.scope_id;
 ELSIF (OLD.scope_id, OLD.node_type, OLD.parent_id, OLD.name, OLD.order_key, OLD.state, OLD.namespace, OLD.config_key, OLD.setting, OLD.version)
       IS DISTINCT FROM (NEW.scope_id, NEW.node_type, NEW.parent_id, NEW.name, NEW.order_key, NEW.state, NEW.namespace, NEW.config_key, NEW.setting, NEW.version) THEN
   UPDATE foundation.config_scope SET version=version+1 WHERE id=OLD.scope_id;
   IF NEW.scope_id IS DISTINCT FROM OLD.scope_id THEN
     UPDATE foundation.config_scope SET version=version+1 WHERE id=NEW.scope_id;
   END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER config_node_scope_version AFTER INSERT OR UPDATE OR DELETE ON foundation.config_node
 FOR EACH ROW EXECUTE FUNCTION foundation.bump_config_scope_version();

-- 直接维护SQL在锁定config_node行之前先取得scope锁，与服务的scope→node顺序一致。
CREATE FUNCTION foundation.lock_config_scopes_for_direct_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_setting('foundation.config_service_write', true) IS DISTINCT FROM 'on' THEN
   PERFORM id FROM foundation.config_scope ORDER BY id FOR UPDATE;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER config_node_scope_lock BEFORE INSERT OR UPDATE OR DELETE ON foundation.config_node
 FOR EACH STATEMENT EXECUTE FUNCTION foundation.lock_config_scopes_for_direct_write();
