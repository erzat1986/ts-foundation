-- 父节点保护触发器先取得类别树锁，容量约束与应用写入共用该锁。
CREATE FUNCTION foundation.guard_registry_node_limits() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_depth integer;
DECLARE subtree_height integer;
BEGIN
  IF TG_OP = 'INSERT' AND (
    SELECT count(*) FROM foundation.registry_node WHERE category=NEW.category
  ) >= 10000 THEN
    RAISE EXCEPTION 'registry category capacity exceeded' USING ERRCODE='23514', CONSTRAINT='registry_category_capacity';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id THEN RETURN NEW; END IF;

  WITH RECURSIVE ancestors(id,parent_id,depth) AS (
    SELECT id,parent_id,1 FROM foundation.registry_node WHERE category=NEW.category AND id=NEW.parent_id
    UNION ALL
    SELECT p.id,p.parent_id,a.depth+1 FROM ancestors a
    JOIN foundation.registry_node p ON p.category=NEW.category AND p.id=a.parent_id WHERE a.depth < 65
  ) SELECT coalesce(max(depth),0) INTO parent_depth FROM ancestors;
  subtree_height := 0;
  IF TG_OP = 'UPDATE' THEN
    WITH RECURSIVE descendants(id,depth) AS (
      SELECT OLD.id,0
      UNION ALL
      SELECT n.id,d.depth+1 FROM descendants d
      JOIN foundation.registry_node n ON n.category=NEW.category AND n.parent_id=d.id WHERE d.depth < 65
    ) SELECT max(depth) INTO subtree_height FROM descendants;
  END IF;
  IF parent_depth + subtree_height > 64 THEN
    RAISE EXCEPTION 'registry tree depth exceeded' USING ERRCODE='23514', CONSTRAINT='registry_tree_depth';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER registry_node_z_limits BEFORE INSERT OR UPDATE OF parent_id ON foundation.registry_node
FOR EACH ROW EXECUTE FUNCTION foundation.guard_registry_node_limits();
