CREATE INDEX CONCURRENTLY security_intent_membership_pending
  ON foundation.security_intent(target_id,subject_id)
  WHERE kind='MEMBERSHIP' AND state NOT IN ('COMPLETE','CANCELLED');
