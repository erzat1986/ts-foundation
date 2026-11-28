BEGIN;

CREATE FUNCTION foundation.require_next_provisioning_plan_version() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE current_version bigint;
BEGIN
  SELECT version INTO current_version FROM foundation.provisioning_plan_current
    WHERE tenant_id=NEW.tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    IF NEW.version<>1 THEN
      RAISE EXCEPTION 'first provisioning plan version must be one' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.version<>current_version+1 THEN
    RAISE EXCEPTION 'provisioning plan version must advance exactly once' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;
CREATE TRIGGER provisioning_plan_next_version
  BEFORE INSERT ON foundation.provisioning_plan
  FOR EACH ROW EXECUTE FUNCTION foundation.require_next_provisioning_plan_version();

CREATE FUNCTION foundation.guard_provisioning_plan_current_version() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.version<>1 THEN
      RAISE EXCEPTION 'current provisioning plan must start at version one' USING ERRCODE='23514';
    END IF;
  ELSIF TG_OP='UPDATE' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.version<>OLD.version+1 THEN
      RAISE EXCEPTION 'current provisioning plan version must advance exactly once' USING ERRCODE='23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'current provisioning plan pointer cannot be deleted' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$body$;
CREATE TRIGGER provisioning_plan_current_monotonic
  BEFORE INSERT OR UPDATE OR DELETE ON foundation.provisioning_plan_current
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_provisioning_plan_current_version();

COMMIT;
