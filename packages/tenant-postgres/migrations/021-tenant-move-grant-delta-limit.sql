ALTER TABLE foundation.tenant_move_command
  ADD CONSTRAINT tenant_move_command_grant_version_limit
  CHECK (CASE WHEN jsonb_typeof(grant_versions) = 'array'
    THEN jsonb_array_length(grant_versions) <= 50000 ELSE false END),
  ADD CONSTRAINT tenant_move_command_grant_delta_limit
  CHECK (CASE
    WHEN jsonb_typeof(added_delta) = 'array' AND jsonb_typeof(removed_delta) = 'array'
    THEN jsonb_array_length(added_delta)::bigint + jsonb_array_length(removed_delta) <= 50000
    ELSE false
  END);
