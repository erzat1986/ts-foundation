ALTER TABLE foundation.security_intent ADD COLUMN operation text;
ALTER TABLE foundation.security_intent ADD CONSTRAINT security_intent_operation_check
  CHECK (operation IS NULL OR (kind='TENANT' AND operation='SUBTREE_MOVE'));
