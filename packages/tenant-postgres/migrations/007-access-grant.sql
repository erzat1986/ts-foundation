CREATE TABLE foundation.access_grant (
 id text PRIMARY KEY, subject_id text NOT NULL REFERENCES foundation.identity_subject(id),
 target_tenant_id text NOT NULL REFERENCES foundation.tenant(id), resource text NOT NULL CHECK(length(resource)>0 AND resource<>'*'),
 actions text[] NOT NULL CHECK(cardinality(actions)>0 AND NOT ('*'=ANY(actions))),
 include_descendants boolean NOT NULL, valid_from timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 state text NOT NULL CHECK(state IN ('ACTIVE','REVOKED')), version integer NOT NULL CHECK(version>0),
 issued_by text NOT NULL REFERENCES foundation.identity_subject(id), CHECK(expires_at>valid_from)
);
CREATE INDEX access_grant_subject ON foundation.access_grant(subject_id,target_tenant_id) WHERE state='ACTIVE';
