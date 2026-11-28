ALTER TABLE foundation.security_effect
  ADD COLUMN route_id text,
  ADD COLUMN route_source_id text,
  ADD CONSTRAINT security_effect_route_identity CHECK (
    (route_id IS NULL AND route_source_id IS NULL)
    OR (kind IN ('READ','WRITE') AND route_version IS NOT NULL AND route_version > 0
        AND route_id IS NOT NULL AND length(route_id) BETWEEN 1 AND 128
        AND route_source_id IS NOT NULL AND length(route_source_id) BETWEEN 1 AND 128)
  );

CREATE FUNCTION foundation.guard_security_effect_route_identity() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  -- 历史行可保留无身份字段；新行或身份字段变更必须提供完整、版本化的route tuple。
  IF TG_OP='UPDATE' AND NEW.route_id IS NULL AND NEW.route_source_id IS NULL
     AND OLD.route_id IS NULL AND OLD.route_source_id IS NULL
     AND NEW.kind IS NOT DISTINCT FROM OLD.kind
     AND NEW.route_version IS NOT DISTINCT FROM OLD.route_version THEN
    RETURN NEW;
  END IF;
  IF NEW.route_id IS NULL AND NEW.route_source_id IS NULL AND NEW.route_version IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.kind NOT IN ('READ','WRITE') OR NEW.route_version IS NULL OR NEW.route_version <= 0
     OR NEW.route_id IS NULL OR length(NEW.route_id) NOT BETWEEN 1 AND 128
     OR NEW.route_source_id IS NULL OR length(NEW.route_source_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'security effect route identity must be complete' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;
CREATE TRIGGER security_effect_route_identity_guard
  BEFORE INSERT OR UPDATE ON foundation.security_effect
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_security_effect_route_identity();
