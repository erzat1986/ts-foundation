UPDATE foundation.isolation_migration m
SET request_id=COALESCE((SELECT a.request_id FROM foundation.audit a WHERE a.aggregate_id=m.id
  ORDER BY a.occurred_at,a.event_id LIMIT 1),m.id)
WHERE request_id IS NULL;
