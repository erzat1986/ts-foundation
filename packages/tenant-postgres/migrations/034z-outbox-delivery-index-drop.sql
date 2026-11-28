-- Standalone statement: drop the old index only after the concurrent replacement has completed.
DROP INDEX CONCURRENTLY IF EXISTS foundation.outbox_delivery_ready;
