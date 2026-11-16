CREATE TABLE foundation.identity_subject (
 id text PRIMARY KEY CHECK (length(id)>0), enabled boolean NOT NULL DEFAULT true,
 session_version integer NOT NULL DEFAULT 1 CHECK (session_version>0)
);
CREATE TABLE foundation.identity_session (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), subject_id text NOT NULL REFERENCES foundation.identity_subject(id),
 token_hash text NOT NULL UNIQUE CHECK (length(token_hash)=64), expires_at timestamptz NOT NULL, session_version integer NOT NULL
);
CREATE TABLE foundation.bootstrap (
 singleton boolean PRIMARY KEY CHECK (singleton), subject_id text NOT NULL REFERENCES foundation.identity_subject(id)
);
CREATE TABLE foundation.membership (
 tenant_id text NOT NULL REFERENCES foundation.tenant(id), subject_id text NOT NULL REFERENCES foundation.identity_subject(id),
 state text NOT NULL CHECK (state IN ('ACTIVE','REVOKED')), version integer NOT NULL CHECK (version>0), PRIMARY KEY(tenant_id,subject_id)
);
CREATE TABLE foundation.administrator (
 id text PRIMARY KEY, subject_id text NOT NULL REFERENCES foundation.identity_subject(id),
 scope_type text NOT NULL CHECK (scope_type IN ('PLATFORM','SUBTREE')), scope_tenant_id text REFERENCES foundation.tenant(id),
 actions text[] NOT NULL CHECK (cardinality(actions)>0), is_owner boolean NOT NULL,
 state text NOT NULL CHECK (state IN ('ACTIVE','REVOKED')), version integer NOT NULL CHECK (version>0),
 CHECK ((scope_type='PLATFORM')=(scope_tenant_id IS NULL)), CHECK (NOT is_owner OR scope_type='PLATFORM')
);
CREATE INDEX administrator_subject ON foundation.administrator(subject_id) WHERE state='ACTIVE';
