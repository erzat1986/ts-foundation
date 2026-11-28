CREATE TABLE foundation.tenant_move_command (
  intent_id uuid PRIMARY KEY REFERENCES foundation.security_intent(id) ON DELETE CASCADE,
  source_parent_id text NOT NULL REFERENCES foundation.tenant(id),
  new_parent_id text NOT NULL REFERENCES foundation.tenant(id),
  plan_hash text NOT NULL CHECK (plan_hash ~ '^[a-f0-9]{64}$'),
  source_version integer NOT NULL CHECK (source_version > 0),
  target_version integer NOT NULL CHECK (target_version > 0),
  tree_version integer NOT NULL CHECK (tree_version > 0),
  evaluated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  grant_versions jsonb NOT NULL CHECK (jsonb_typeof(grant_versions) = 'array'),
  added_delta jsonb NOT NULL CHECK (jsonb_typeof(added_delta) = 'array'),
  removed_delta jsonb NOT NULL CHECK (jsonb_typeof(removed_delta) = 'array'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
