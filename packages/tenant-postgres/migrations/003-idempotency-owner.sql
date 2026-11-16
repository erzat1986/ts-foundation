ALTER TABLE foundation.idempotency ADD COLUMN owner_token uuid NOT NULL DEFAULT gen_random_uuid();
