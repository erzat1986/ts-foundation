BEGIN;

-- COMPLETE is terminal only when the durable cursor also records COMPLETE.
-- A nonterminal workflow may legitimately retain a COMPLETE cursor while an
-- authorized worker resumes the final completion transaction.
ALTER TABLE foundation.workflow
  ADD CONSTRAINT provisioning_workflow_terminal_cursor
  CHECK (type <> 'PROVISION' OR state <> 'COMPLETE' OR step = 'COMPLETE') NOT VALID;

ALTER TABLE foundation.workflow
  VALIDATE CONSTRAINT provisioning_workflow_terminal_cursor;

COMMIT;
