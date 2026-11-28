-- Standalone statement: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
-- Keep the existing audit index until the replacement is valid.
CREATE INDEX CONCURRENTLY audit_aggregate_occurred_event_v2
  ON foundation.audit(aggregate_id,occurred_at DESC,event_id DESC);
