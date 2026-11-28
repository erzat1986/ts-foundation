BEGIN;

ALTER TABLE foundation.outbox
  ADD COLUMN attempt integer NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 2147483647),
  ADD COLUMN available_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN lease_owner text CHECK (lease_owner IS NULL OR (length(lease_owner) BETWEEN 1 AND 200 AND btrim(lease_owner)=lease_owner)),
  ADD COLUMN lease_until timestamptz,
  ADD COLUMN last_failure_code text CHECK (last_failure_code IS NULL OR last_failure_code IN ('DELIVERY_FAILED','INVALID_EVENT')),
  ADD COLUMN dead_lettered_at timestamptz,
  ADD CONSTRAINT outbox_lease_owner_pair CHECK ((lease_owner IS NULL)=(lease_until IS NULL)),
  ADD CONSTRAINT outbox_delivered_unleased CHECK (delivered_at IS NULL OR lease_owner IS NULL),
  ADD CONSTRAINT outbox_dead_letter_unleased CHECK (dead_lettered_at IS NULL OR lease_owner IS NULL);

COMMIT;
