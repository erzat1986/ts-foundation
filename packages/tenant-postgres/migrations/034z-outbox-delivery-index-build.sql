-- Standalone statement: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
-- Keep the existing ready-row index until this replacement is valid.
CREATE INDEX CONCURRENTLY outbox_delivery_ready_v2
  ON foundation.outbox(available_at,occurred_at,event_id)
  WHERE delivered_at IS NULL AND dead_lettered_at IS NULL;
