BEGIN;

CREATE TABLE foundation.event_consumer_watermark (
  consumer_id text NOT NULL CHECK (length(consumer_id) BETWEEN 1 AND 200 AND btrim(consumer_id)=consumer_id),
  aggregate_id text NOT NULL CHECK (length(aggregate_id) BETWEEN 1 AND 200 AND btrim(aggregate_id)=aggregate_id),
  highest_version bigint NOT NULL DEFAULT 0 CHECK (highest_version >= 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (consumer_id,aggregate_id)
);

CREATE TABLE foundation.event_consumer_inbox (
  consumer_id text NOT NULL CHECK (length(consumer_id) BETWEEN 1 AND 200 AND btrim(consumer_id)=consumer_id),
  event_id text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200 AND btrim(event_id)=event_id),
  aggregate_id text NOT NULL CHECK (length(aggregate_id) BETWEEN 1 AND 200 AND btrim(aggregate_id)=aggregate_id),
  aggregate_version bigint NOT NULL CHECK (aggregate_version > 0),
  event_hash char(64) NOT NULL CHECK (event_hash ~ '^[0-9a-f]{64}$'),
  disposition text NOT NULL CHECK (disposition IN ('APPLIED','STALE')),
  processed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (consumer_id,event_id)
);

CREATE INDEX event_consumer_inbox_aggregate_version
  ON foundation.event_consumer_inbox(consumer_id,aggregate_id,aggregate_version DESC);

COMMIT;
