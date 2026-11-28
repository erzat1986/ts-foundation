ALTER TABLE foundation.workflow
  ADD COLUMN request_id text,
  ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 2147483647);

-- Backfill provisioning request IDs from their workflow-scoped request audit.
UPDATE foundation.workflow w
SET request_id = (
  SELECT a.request_id FROM foundation.audit a
  WHERE a.aggregate_id = w.id AND a.action = 'tenant.provision.request'
  ORDER BY a.occurred_at, a.event_id LIMIT 1
)
WHERE w.type <> 'TENANT_PURGE';

-- Pair historical purge workflows and their tenant-scoped request audits in creation order.
WITH purge_workflows AS (
  SELECT p.workflow_id, p.tenant_id,
    row_number() OVER (PARTITION BY p.tenant_id ORDER BY p.created_at, p.workflow_id) AS ordinal
  FROM foundation.tenant_purge_workflow p
), purge_requests AS (
  SELECT substring(a.aggregate_id FROM length('tenant:') + 1) AS tenant_id, a.request_id,
    row_number() OVER (PARTITION BY a.aggregate_id ORDER BY a.occurred_at, a.event_id) AS ordinal
  FROM foundation.audit a
  WHERE a.action = 'tenant.purge.requested' AND a.aggregate_id LIKE 'tenant:%'
)
UPDATE foundation.workflow w
SET request_id = r.request_id
FROM purge_workflows p JOIN purge_requests r USING (tenant_id, ordinal)
WHERE w.id = p.workflow_id AND w.type = 'TENANT_PURGE';

CREATE FUNCTION foundation.bump_job_snapshot_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.state, NEW.step, NEW.attempt) IS DISTINCT FROM (OLD.state, OLD.step, OLD.attempt) THEN
    NEW.version := OLD.version + 1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER workflow_job_snapshot_version BEFORE UPDATE ON foundation.workflow
  FOR EACH ROW EXECUTE FUNCTION foundation.bump_job_snapshot_version();

ALTER TABLE foundation.security_intent
  ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 2147483647);
CREATE FUNCTION foundation.bump_security_intent_job_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state IS DISTINCT FROM OLD.state THEN NEW.version := OLD.version + 1; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER security_intent_job_snapshot_version BEFORE UPDATE ON foundation.security_intent
  FOR EACH ROW EXECUTE FUNCTION foundation.bump_security_intent_job_version();
