BEGIN;

ALTER TABLE foundation.workflow
  ADD COLUMN authorized_subject_id text,
  ADD COLUMN handoff_version bigint NOT NULL DEFAULT 0;

-- 历史发起人是唯一可安全沿用的授权主体；缺少发起人时冻结未完成流程，不猜身份。
UPDATE foundation.workflow
SET authorized_subject_id=initiator_subject_id
WHERE type='PROVISION' AND initiator_subject_id IS NOT NULL;

UPDATE foundation.workflow
SET state='BLOCKED_AUTH', owner=NULL, lease_until=NULL
WHERE type='PROVISION' AND state<>'COMPLETE' AND initiator_subject_id IS NULL;

ALTER TABLE foundation.workflow
  ADD CONSTRAINT workflow_authorized_subject_length
    CHECK (authorized_subject_id IS NULL OR length(authorized_subject_id) BETWEEN 1 AND 200),
  ADD CONSTRAINT workflow_handoff_version_range
    CHECK (handoff_version BETWEEN 0 AND 9007199254740991),
  ADD CONSTRAINT workflow_initial_authority_matches_initiator
    CHECK (type<>'PROVISION' OR handoff_version>0 OR authorized_subject_id IS NOT DISTINCT FROM initiator_subject_id);

CREATE FUNCTION foundation.guard_provisioning_workflow_authority() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF OLD.type='PROVISION' AND NEW.type='PROVISION' THEN
    IF NEW.authorized_subject_id IS DISTINCT FROM OLD.authorized_subject_id THEN
      IF NEW.authorized_subject_id IS NULL OR NEW.handoff_version<>OLD.handoff_version+1 THEN
        RAISE EXCEPTION 'provisioning authority changes require one handoff version increment' USING ERRCODE='23514';
      END IF;
    ELSIF NEW.handoff_version<>OLD.handoff_version THEN
      RAISE EXCEPTION 'provisioning handoff version must not change without an authority change' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END
$body$;

CREATE TRIGGER provisioning_workflow_authority_guard
  BEFORE UPDATE OF authorized_subject_id,handoff_version ON foundation.workflow
  FOR EACH ROW EXECUTE FUNCTION foundation.guard_provisioning_workflow_authority();

COMMIT;
