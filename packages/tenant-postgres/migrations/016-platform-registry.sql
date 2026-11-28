CREATE TABLE foundation.registry_tree (
  category text PRIMARY KEY CHECK (category IN ('MODULE','RESOURCE','DATASOURCE')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0)
);
INSERT INTO foundation.registry_tree(category) VALUES ('MODULE'),('RESOURCE'),('DATASOURCE');

CREATE FUNCTION foundation.valid_registry_pool_policy(policy jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE item record;
DECLARE raw_value text;
DECLARE numeric_value numeric;
BEGIN
  IF policy IS NULL THEN RETURN true; END IF;
  IF jsonb_typeof(policy) <> 'object' THEN RETURN false; END IF;
  FOR item IN SELECT key,value FROM jsonb_each(policy) LOOP
    IF item.key NOT IN ('maxPoolSize','minIdle','maxLifetimeMs','idleTimeoutMs','connectionTimeoutMs') OR jsonb_typeof(item.value) <> 'number' THEN RETURN false; END IF;
    raw_value := item.value #>> '{}';
    IF length(raw_value) > 32 OR raw_value !~ '^-?[0-9]+([.]0+)?$' THEN RETURN false; END IF;
    numeric_value := raw_value::numeric;
    IF numeric_value <> trunc(numeric_value) OR abs(numeric_value) > 9007199254740991 THEN RETURN false; END IF;
    IF item.key IN ('maxPoolSize','minIdle') AND numeric_value > 1000 THEN RETURN false; END IF;
    IF item.key='connectionTimeoutMs' AND numeric_value > 300000 THEN RETURN false; END IF;
    IF item.key IN ('maxLifetimeMs','idleTimeoutMs') AND numeric_value > 2592000000 THEN RETURN false; END IF;
    IF item.key IN ('maxPoolSize','connectionTimeoutMs') AND numeric_value <= 0 THEN RETURN false; END IF;
    IF item.key IN ('minIdle','maxLifetimeMs','idleTimeoutMs') AND numeric_value < 0 THEN RETURN false; END IF;
  END LOOP;
  IF policy ? 'minIdle' AND policy ? 'maxPoolSize' AND (policy->>'minIdle')::numeric > (policy->>'maxPoolSize')::numeric THEN RETURN false; END IF;
  RETURN true;
END $$;

CREATE TABLE foundation.registry_node (
  category text NOT NULL CHECK (category IN ('MODULE','RESOURCE','DATASOURCE')),
  id text NOT NULL CHECK (length(btrim(id)) BETWEEN 1 AND 128 AND id=btrim(id)),
  parent_id text,
  node_type text,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200 AND name=btrim(name)),
  order_key text NOT NULL CHECK (length(btrim(order_key)) BETWEEN 1 AND 128 AND order_key=btrim(order_key)),
  state text NOT NULL CHECK (state IN ('ACTIVE','INACTIVE','DELETED')),
  version bigint NOT NULL CHECK (version > 0),
  code text,
  service_name text,
  client_type text,
  res_type text,
  page_path text,
  icon text,
  glyph text,
  adapter_type text,
  pool_policy jsonb,
  secret_configured boolean,
  description text,
  PRIMARY KEY (category,id),
  FOREIGN KEY (category,parent_id) REFERENCES foundation.registry_node(category,id) DEFERRABLE INITIALLY IMMEDIATE,
  CHECK (code IS NULL OR (length(btrim(code)) BETWEEN 1 AND 500 AND code=btrim(code))),
  CHECK (service_name IS NULL OR (length(btrim(service_name)) BETWEEN 1 AND 500 AND service_name=btrim(service_name))),
  CHECK (client_type IS NULL OR (length(btrim(client_type)) BETWEEN 1 AND 500 AND client_type=btrim(client_type))),
  CHECK (res_type IS NULL OR (length(btrim(res_type)) BETWEEN 1 AND 500 AND res_type=btrim(res_type))),
  CHECK (page_path IS NULL OR (length(btrim(page_path)) BETWEEN 1 AND 2000 AND page_path=btrim(page_path))),
  CHECK (icon IS NULL OR (length(btrim(icon)) BETWEEN 1 AND 500 AND icon=btrim(icon))),
  CHECK (glyph IS NULL OR (length(btrim(glyph)) BETWEEN 1 AND 500 AND glyph=btrim(glyph))),
  CHECK (adapter_type IS NULL OR (length(btrim(adapter_type)) BETWEEN 1 AND 128 AND adapter_type=btrim(adapter_type))),
  CHECK (description IS NULL OR (length(btrim(description)) BETWEEN 1 AND 2000 AND description=btrim(description))),
  CHECK (foundation.valid_registry_pool_policy(pool_policy)),
  CHECK (category <> 'MODULE' OR (node_type IS NULL AND client_type IS NULL AND res_type IS NULL AND page_path IS NULL AND icon IS NULL AND glyph IS NULL AND adapter_type IS NULL AND pool_policy IS NULL AND secret_configured IS NULL)),
  CHECK (category <> 'RESOURCE' OR (node_type IS NULL AND code IS NULL AND service_name IS NULL AND adapter_type IS NULL AND pool_policy IS NULL AND secret_configured IS NULL)),
  CHECK (category <> 'DATASOURCE' OR (node_type IS NOT NULL AND (
    (node_type='GROUP' AND adapter_type IS NULL AND pool_policy IS NULL AND secret_configured IS NULL) OR
    (node_type='SOURCE' AND adapter_type IS NOT NULL AND length(btrim(adapter_type)) BETWEEN 1 AND 128 AND adapter_type=btrim(adapter_type) AND secret_configured IS NOT NULL)
  ))),
  CHECK (category <> 'DATASOURCE' OR (code IS NULL AND service_name IS NULL AND client_type IS NULL AND res_type IS NULL AND page_path IS NULL AND icon IS NULL AND glyph IS NULL))
);
CREATE INDEX registry_node_order_idx ON foundation.registry_node(category,parent_id,order_key,id) WHERE state <> 'DELETED';
CREATE UNIQUE INDEX registry_module_code_idx ON foundation.registry_node(code) WHERE category='MODULE' AND code IS NOT NULL AND state <> 'DELETED';

CREATE FUNCTION foundation.guard_registry_node_parent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_state text;
DECLARE has_cycle boolean;
BEGIN
  IF TG_OP='UPDATE' AND NEW.category IS DISTINCT FROM OLD.category THEN
    RAISE EXCEPTION 'registry category is immutable' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM foundation.registry_tree WHERE category=NEW.category FOR UPDATE;
  IF NEW.parent_id IS NOT NULL THEN
    SELECT state INTO parent_state FROM foundation.registry_node WHERE category=NEW.category AND id=NEW.parent_id FOR UPDATE;
    IF NOT FOUND OR (NEW.state='ACTIVE' AND parent_state<>'ACTIVE') OR (parent_state='DELETED' AND NEW.state<>'DELETED') THEN
      RAISE EXCEPTION 'registry parent state is invalid' USING ERRCODE='23514';
    END IF;
    WITH RECURSIVE ancestors(id,parent_id,path,cycle) AS (
      SELECT id,parent_id,ARRAY[id]::text[],id=NEW.id FROM foundation.registry_node WHERE category=NEW.category AND id=NEW.parent_id
      UNION ALL
      SELECT parent.id,parent.parent_id,ancestors.path||parent.id,parent.id=ANY(ancestors.path)
      FROM ancestors JOIN foundation.registry_node parent ON parent.category=NEW.category AND parent.id=ancestors.parent_id
      WHERE NOT ancestors.cycle
    ) SELECT EXISTS(SELECT 1 FROM ancestors WHERE id=NEW.id OR cycle) INTO has_cycle;
    IF has_cycle THEN RAISE EXCEPTION 'registry node cycle' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER registry_node_parent_guard BEFORE INSERT OR UPDATE OF category,parent_id,state ON foundation.registry_node
FOR EACH ROW EXECUTE FUNCTION foundation.guard_registry_node_parent();

CREATE TABLE foundation.registry_reference (
  category text NOT NULL,
  node_id text NOT NULL,
  reference_type text NOT NULL CHECK (length(reference_type) BETWEEN 1 AND 100),
  reference_id text NOT NULL CHECK (length(reference_id) BETWEEN 1 AND 200),
  PRIMARY KEY(category,node_id,reference_type,reference_id),
  FOREIGN KEY(category,node_id) REFERENCES foundation.registry_node(category,id) DEFERRABLE INITIALLY IMMEDIATE
);

CREATE FUNCTION foundation.guard_registry_reference() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM foundation.registry_tree WHERE category=NEW.category FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM foundation.registry_node WHERE category=NEW.category AND id=NEW.node_id AND state='ACTIVE') THEN
    RAISE EXCEPTION 'registry reference target must be active' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER registry_reference_guard BEFORE INSERT OR UPDATE ON foundation.registry_reference
FOR EACH ROW EXECUTE FUNCTION foundation.guard_registry_reference();

CREATE FUNCTION foundation.guard_registry_node_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    PERFORM 1 FROM foundation.registry_tree WHERE category=OLD.category FOR UPDATE;
    IF NEW.state <> 'ACTIVE' AND EXISTS (SELECT 1 FROM foundation.registry_node WHERE category=OLD.category AND parent_id=OLD.id AND state='ACTIVE') THEN
      RAISE EXCEPTION 'active registry children must be deactivated first' USING ERRCODE='23514';
    END IF;
    IF NEW.state='DELETED' AND EXISTS (SELECT 1 FROM foundation.registry_node WHERE category=OLD.category AND parent_id=OLD.id AND state<>'DELETED') THEN
      RAISE EXCEPTION 'registry children must be deleted first' USING ERRCODE='23514';
    END IF;
    IF NEW.state <> 'ACTIVE' AND EXISTS (SELECT 1 FROM foundation.registry_reference WHERE category=OLD.category AND node_id=OLD.id) THEN
      RAISE EXCEPTION 'registry nodes with references must remain active' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER registry_node_state_guard BEFORE UPDATE OF state ON foundation.registry_node
FOR EACH ROW EXECUTE FUNCTION foundation.guard_registry_node_state();

\n