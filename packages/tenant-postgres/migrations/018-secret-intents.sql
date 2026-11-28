CREATE TABLE foundation.secret_intent (
  id text PRIMARY KEY CHECK (length(btrim(id)) BETWEEN 1 AND 128 AND id=btrim(id)),
  owner_kind text NOT NULL CHECK (owner_kind IN ('THIRD_PARTY_MAPPING','DATASOURCE_SOURCE')),
  owner_id text NOT NULL CHECK (length(btrim(owner_id)) BETWEEN 1 AND 128 AND owner_id=btrim(owner_id)),
  owner_slot text NOT NULL CHECK (length(btrim(owner_slot)) BETWEEN 1 AND 128 AND owner_slot=btrim(owner_slot)),
  operation text NOT NULL CHECK (operation IN ('PUT','ROTATE','DELETE')),
  expected_owner_version bigint NOT NULL CHECK (expected_owner_version > 0),
  actor_subject_id text NOT NULL CHECK (length(btrim(actor_subject_id)) BETWEEN 1 AND 200 AND actor_subject_id=btrim(actor_subject_id)),
  actor_session_ref text NOT NULL CHECK (length(btrim(actor_session_ref)) BETWEEN 1 AND 200 AND actor_session_ref=btrim(actor_session_ref)),
  provider_id text NOT NULL CHECK (length(btrim(provider_id)) BETWEEN 1 AND 128 AND provider_id=btrim(provider_id)),
  write_key text NOT NULL UNIQUE CHECK (length(btrim(write_key)) BETWEEN 1 AND 200 AND write_key=btrim(write_key)),
  delete_key text NOT NULL UNIQUE CHECK (length(btrim(delete_key)) BETWEEN 1 AND 200 AND delete_key=btrim(delete_key)),
  old_secret_ref text,
  new_secret_ref text,
  write_receipt_ref text,
  delete_receipt_ref text,
  cleanup_target text CHECK (cleanup_target IS NULL OR cleanup_target IN ('NEW_REF','OLD_REF')),
  state text NOT NULL CHECK (state IN ('PREPARED','WRITE_UNKNOWN','STORED','DELETE_UNKNOWN','STORE_DELETED','DB_COMMITTED','CLEANUP_PENDING','BLOCKED_AUTH','CONFLICT','FAILED','COMPLETE')),
  resume_state text CHECK (resume_state IS NULL OR resume_state IN ('PREPARED','WRITE_UNKNOWN','STORED','DELETE_UNKNOWN','STORE_DELETED','DB_COMMITTED','CLEANUP_PENDING')),
  version bigint NOT NULL CHECK (version > 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK ((state='BLOCKED_AUTH') = (resume_state IS NOT NULL)),
  CHECK ((state='CLEANUP_PENDING' OR (state='DELETE_UNKNOWN' AND operation<>'DELETE') OR
          (state='BLOCKED_AUTH' AND operation<>'DELETE' AND resume_state IN ('CLEANUP_PENDING','DELETE_UNKNOWN'))) = (cleanup_target IS NOT NULL)),
  CHECK (cleanup_target IS NULL OR (cleanup_target='NEW_REF' AND operation IN ('PUT','ROTATE') AND new_secret_ref IS NOT NULL)
     OR (cleanup_target='OLD_REF' AND operation='ROTATE' AND old_secret_ref IS NOT NULL)),
  CHECK ((operation='PUT' AND old_secret_ref IS NULL) OR (operation IN ('ROTATE','DELETE') AND old_secret_ref IS NOT NULL)),
  CHECK ((operation='DELETE' AND new_secret_ref IS NULL) OR operation IN ('PUT','ROTATE')),
  CHECK (old_secret_ref IS NULL OR length(btrim(old_secret_ref)) BETWEEN 1 AND 2048),
  CHECK (new_secret_ref IS NULL OR length(btrim(new_secret_ref)) BETWEEN 1 AND 2048),
  CHECK (write_receipt_ref IS NULL OR length(btrim(write_receipt_ref)) BETWEEN 1 AND 2048),
  CHECK (delete_receipt_ref IS NULL OR length(btrim(delete_receipt_ref)) BETWEEN 1 AND 2048),
  CHECK (updated_at >= created_at)
);
CREATE UNIQUE INDEX secret_intent_one_pending_owner_slot
  ON foundation.secret_intent(owner_kind,owner_id,owner_slot)
  WHERE state NOT IN ('CONFLICT','FAILED','COMPLETE');
CREATE INDEX secret_intent_pending_updated
  ON foundation.secret_intent(updated_at,id)
  WHERE state NOT IN ('CONFLICT','FAILED','COMPLETE');

CREATE FUNCTION foundation.guard_secret_intent_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_kind IS DISTINCT FROM OLD.owner_kind OR NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.owner_slot IS DISTINCT FROM OLD.owner_slot OR
     NEW.operation IS DISTINCT FROM OLD.operation OR NEW.expected_owner_version IS DISTINCT FROM OLD.expected_owner_version OR
     NEW.actor_subject_id IS DISTINCT FROM OLD.actor_subject_id OR NEW.actor_session_ref IS DISTINCT FROM OLD.actor_session_ref OR
     NEW.provider_id IS DISTINCT FROM OLD.provider_id OR NEW.write_key IS DISTINCT FROM OLD.write_key OR NEW.delete_key IS DISTINCT FROM OLD.delete_key THEN
    RAISE EXCEPTION 'secret intent identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'secret intent version must advance once' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER secret_intent_identity_guard BEFORE UPDATE ON foundation.secret_intent
FOR EACH ROW EXECUTE FUNCTION foundation.guard_secret_intent_identity();
