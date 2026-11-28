-- Standalone statement: restore the stable index name after the old index is removed.
ALTER INDEX foundation.audit_aggregate_occurred_event_v2 RENAME TO audit_aggregate_occurred_event;
