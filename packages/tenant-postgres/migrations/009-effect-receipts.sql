ALTER TABLE foundation.security_effect
  ADD COLUMN provider_id text,
  ADD COLUMN receipt_reference text;

ALTER TABLE foundation.security_effect
  DROP CONSTRAINT security_effect_state_check;

ALTER TABLE foundation.security_effect
  ADD CONSTRAINT security_effect_state_check
    CHECK(state IN ('STARTED','SUCCEEDED','FAILED','UNKNOWN')),
  ADD CONSTRAINT security_effect_receipt_pair
    CHECK ((provider_id IS NULL AND receipt_reference IS NULL)
        OR (provider_id IS NOT NULL AND length(provider_id) BETWEEN 1 AND 64
            AND (receipt_reference IS NULL OR length(receipt_reference) BETWEEN 1 AND 512)));
