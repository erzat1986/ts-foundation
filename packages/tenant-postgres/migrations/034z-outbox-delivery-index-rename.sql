-- Standalone statement: restore the stable index name after the old index is removed.
ALTER INDEX foundation.outbox_delivery_ready_v2 RENAME TO outbox_delivery_ready;
