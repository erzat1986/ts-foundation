ALTER TABLE foundation.secret_intent
  ADD COLUMN cleanup_no_effect boolean NOT NULL DEFAULT false;

-- 回填来自既有事件，保留 intent 版本与事件序列。
DO $$
BEGIN
  ALTER TABLE foundation.secret_intent DISABLE TRIGGER secret_intent_identity_guard;
  UPDATE foundation.secret_intent AS intent
  SET cleanup_no_effect = true
  WHERE intent.cleanup_target IS NOT NULL
    AND (intent.state = 'CLEANUP_PENDING' OR
         (intent.state = 'BLOCKED_AUTH' AND intent.resume_state = 'CLEANUP_PENDING'))
    AND EXISTS (
      SELECT 1 FROM foundation.audit AS audit
      WHERE audit.aggregate_id = 'secret-intent:' || intent.id
        AND audit.action = 'secret-intent.cleanup-no-effect'
    );
  ALTER TABLE foundation.secret_intent ENABLE TRIGGER secret_intent_identity_guard;
END;
$$;

ALTER TABLE foundation.secret_intent
  ADD CONSTRAINT secret_intent_cleanup_no_effect_state CHECK (
    NOT cleanup_no_effect OR
    (cleanup_target IS NOT NULL AND
     (state = 'CLEANUP_PENDING' OR
      (state = 'BLOCKED_AUTH' AND resume_state = 'CLEANUP_PENDING')))
  );
