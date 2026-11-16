ALTER TABLE foundation.security_intent
  ADD COLUMN subject_id text REFERENCES foundation.identity_subject(id);

ALTER TABLE foundation.security_intent
  DROP CONSTRAINT security_intent_kind_check,
  ADD CONSTRAINT security_intent_kind_check
    CHECK(kind IN ('TENANT','SUBJECT','SESSION','GRANT','MEMBERSHIP')),
  ADD CONSTRAINT security_intent_membership_subject
    CHECK ((kind='MEMBERSHIP') = (subject_id IS NOT NULL));

CREATE INDEX security_intent_membership_pending
  ON foundation.security_intent(target_id,subject_id)
  WHERE kind='MEMBERSHIP' AND state NOT IN ('COMPLETE','CANCELLED');
