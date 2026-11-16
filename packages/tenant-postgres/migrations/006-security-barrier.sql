CREATE TABLE foundation.security_intent (
 id uuid PRIMARY KEY, kind text NOT NULL CHECK(kind IN ('TENANT','SUBJECT','SESSION','GRANT')),
 target_id text NOT NULL, expected_version integer NOT NULL CHECK(expected_version>0),
 actor_subject_id text NOT NULL, actor_session_ref text NOT NULL,
 state text NOT NULL CHECK(state IN ('PENDING','BLOCKED_AUTH','CONFLICT','COMPLETE','CANCELLED')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX security_intent_pending ON foundation.security_intent(kind,target_id) WHERE state NOT IN ('COMPLETE','CANCELLED');
CREATE TABLE foundation.security_effect (
 id uuid PRIMARY KEY, actor_subject_id text NOT NULL, actor_session_ref text NOT NULL,
 target_tenant_id text NOT NULL, resource text NOT NULL, action text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('READ','WRITE','EFFECT')),
 identity_version integer NOT NULL, tree_version integer NOT NULL, route_version integer,
 ancestor_ids text[] NOT NULL, grant_ids text[] NOT NULL,
 backend_pid integer NOT NULL, state text NOT NULL CHECK(state IN ('STARTED','SUCCEEDED','UNKNOWN')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX security_effect_unresolved ON foundation.security_effect(target_tenant_id) WHERE state IN ('STARTED','UNKNOWN');
CREATE TABLE foundation.security_freeze (
 tenant_id text PRIMARY KEY, mode text NOT NULL CHECK(mode IN ('WRITE_FROZEN','ALL_FROZEN'))
);
