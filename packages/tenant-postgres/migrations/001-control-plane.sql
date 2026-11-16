CREATE SCHEMA foundation;
CREATE TABLE foundation.tenant (
 id text PRIMARY KEY,
 parent_id text REFERENCES foundation.tenant(id),
 name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
 local_state text NOT NULL CHECK (local_state IN ('ACTIVE','INACTIVE','ARCHIVED','PURGING','PURGED')),
 provisioning_state text NOT NULL CHECK (provisioning_state IN ('PENDING','PROVISIONING','READY','FAILED')),
 isolation_mode text NOT NULL CHECK (isolation_mode IN ('SHARED','DEDICATED')),
 version integer NOT NULL CHECK (version > 0),
 CHECK (parent_id IS DISTINCT FROM id)
);
CREATE TABLE foundation.tenant_closure (
 ancestor_id text NOT NULL REFERENCES foundation.tenant(id),
 descendant_id text NOT NULL REFERENCES foundation.tenant(id),
 depth integer NOT NULL CHECK (depth >= 0),
 PRIMARY KEY (ancestor_id, descendant_id),
 CHECK ((ancestor_id=descendant_id) = (depth=0))
);
CREATE INDEX tenant_closure_descendant ON foundation.tenant_closure(descendant_id, depth);
CREATE TABLE foundation.audit (
 event_id text PRIMARY KEY, aggregate_id text NOT NULL, aggregate_version integer NOT NULL,
 actor_id text NOT NULL, action text NOT NULL, request_id text NOT NULL, occurred_at timestamptz NOT NULL
);
CREATE TABLE foundation.outbox (
 event_id text PRIMARY KEY, aggregate_id text NOT NULL, aggregate_version integer NOT NULL,
 type text NOT NULL, payload jsonb NOT NULL, occurred_at timestamptz NOT NULL,
 delivered_at timestamptz
);
CREATE TABLE foundation.idempotency (
 subject_id text NOT NULL, scope text NOT NULL, operation text NOT NULL, key text NOT NULL,
 input_hash text NOT NULL, result_ref text, state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','COMPLETE')),
 PRIMARY KEY(subject_id,scope,operation,key),
 CHECK ((state='COMPLETE') = (result_ref IS NOT NULL))
);
CREATE TABLE foundation.workflow (
 id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES foundation.tenant(id), type text NOT NULL,
 state text NOT NULL DEFAULT 'PENDING', step text NOT NULL DEFAULT 'REQUESTED',
 attempt integer NOT NULL DEFAULT 0, owner text, lease_until timestamptz,
 CHECK (attempt>=0), CHECK ((owner IS NULL)=(lease_until IS NULL))
);
