CREATE TABLE foundation.config_scope (
 id text PRIMARY KEY,
 scope_type text NOT NULL CHECK (scope_type IN ('PLATFORM','TENANT')),
 tenant_id text REFERENCES foundation.tenant(id),
 version integer NOT NULL CHECK (version > 0),
 CHECK (
   (scope_type='PLATFORM' AND id='PLATFORM' AND tenant_id IS NULL) OR
   (scope_type='TENANT' AND tenant_id IS NOT NULL AND id='TENANT:' || tenant_id)
 )
);
INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES('PLATFORM','PLATFORM',NULL,1);

CREATE TABLE foundation.config_node (
 id text PRIMARY KEY,
 scope_id text NOT NULL REFERENCES foundation.config_scope(id) ON DELETE CASCADE,
 parent_id text,
 node_type text NOT NULL CHECK (node_type IN ('GROUP','VALUE')),
 name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
 order_key text NOT NULL CHECK (length(order_key)>0),
 state text NOT NULL CHECK (state IN ('ACTIVE','INACTIVE','DELETED')),
 version integer NOT NULL CHECK (version > 0),
 namespace text,
 config_key text,
 setting jsonb,
 UNIQUE(id,scope_id),
 FOREIGN KEY(parent_id,scope_id) REFERENCES foundation.config_node(id,scope_id),
 CHECK (
   (node_type='GROUP' AND namespace IS NULL AND config_key IS NULL AND setting IS NULL) OR
   (node_type='VALUE' AND namespace IS NOT NULL AND length(btrim(namespace))>0 AND config_key IS NOT NULL AND length(btrim(config_key))>0 AND setting IS NOT NULL)
 )
);
CREATE UNIQUE INDEX config_node_scope_key_unique ON foundation.config_node(scope_id,namespace,config_key) WHERE node_type='VALUE' AND state<>'DELETED';
CREATE INDEX config_node_parent_order ON foundation.config_node(scope_id,parent_id,order_key,id);

CREATE FUNCTION foundation.validate_config_node_parent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_type text;
DECLARE parent_state text;
DECLARE cyclic boolean;
BEGIN
 IF NEW.parent_id IS NULL THEN
   IF NEW.node_type='VALUE' THEN
     RAISE EXCEPTION 'VALUE nodes must be children of a GROUP' USING ERRCODE='23514';
   END IF;
   RETURN NEW;
 END IF;
 -- 与GROUP状态/类型更新争用同一父行锁，避免并发插入留下活子节点挂在已删除父节点下。
 SELECT node_type,state INTO parent_type,parent_state FROM foundation.config_node WHERE id=NEW.parent_id AND scope_id=NEW.scope_id FOR UPDATE;
 IF parent_type IS DISTINCT FROM 'GROUP' OR (NEW.state='ACTIVE' AND parent_state<>'ACTIVE') OR
    (parent_state='DELETED' AND NEW.state<>'DELETED') THEN
   RAISE EXCEPTION 'configuration parent must be a GROUP and active for active children' USING ERRCODE='23514';
 END IF;
 IF TG_OP='UPDATE' AND NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN
   WITH RECURSIVE ancestors(id,parent_id,path,cycle) AS (
     SELECT id,parent_id,ARRAY[id],id=NEW.id FROM foundation.config_node WHERE id=NEW.parent_id AND scope_id=NEW.scope_id
     UNION ALL
     SELECT parent.id,parent.parent_id,ancestors.path||parent.id,parent.id=ANY(ancestors.path)
     FROM ancestors JOIN foundation.config_node parent ON parent.id=ancestors.parent_id AND parent.scope_id=NEW.scope_id
     WHERE NOT ancestors.cycle
   ) SELECT EXISTS(SELECT 1 FROM ancestors WHERE id=NEW.id OR cycle) INTO cyclic;
   IF cyclic THEN RAISE EXCEPTION 'configuration node cycle' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER config_node_parent_guard BEFORE INSERT OR UPDATE OF parent_id,scope_id,node_type,state ON foundation.config_node
 FOR EACH ROW EXECUTE FUNCTION foundation.validate_config_node_parent();

-- 语句级触发器早于行锁执行；重挂竞争时快速失败，避免等待期间形成旧快照环。
CREATE FUNCTION foundation.guard_config_node_reparent_statement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT pg_try_advisory_xact_lock(73004, 1) THEN
   RAISE EXCEPTION 'configuration tree reparent conflict' USING ERRCODE='40001';
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER config_node_reparent_statement_guard BEFORE UPDATE OF parent_id ON foundation.config_node
 FOR EACH STATEMENT EXECUTE FUNCTION foundation.guard_config_node_reparent_statement();

CREATE FUNCTION foundation.prevent_group_demotion_with_children() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.node_type='GROUP' AND NEW.node_type<>'GROUP' AND EXISTS (
   SELECT 1 FROM foundation.config_node child WHERE child.scope_id=OLD.scope_id AND child.parent_id=OLD.id
 ) THEN
   RAISE EXCEPTION 'GROUP nodes with children cannot change node type' USING ERRCODE='23514';
 END IF;
 IF OLD.node_type='GROUP' AND NEW.state='DELETED' AND OLD.state<>'DELETED' AND EXISTS (
   SELECT 1 FROM foundation.config_node child WHERE child.scope_id=OLD.scope_id AND child.parent_id=OLD.id AND child.state<>'DELETED'
 ) THEN
   RAISE EXCEPTION 'GROUP nodes with children cannot be deleted' USING ERRCODE='23514';
 END IF;
 IF OLD.node_type='GROUP' AND OLD.state='ACTIVE' AND NEW.state<>'ACTIVE' AND EXISTS (
   SELECT 1 FROM foundation.config_node child WHERE child.scope_id=OLD.scope_id AND child.parent_id=OLD.id AND child.state='ACTIVE'
 ) THEN
   RAISE EXCEPTION 'GROUP nodes with active children cannot be deactivated' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER config_node_group_children_guard BEFORE UPDATE OF node_type,state ON foundation.config_node
 FOR EACH ROW EXECUTE FUNCTION foundation.prevent_group_demotion_with_children();
