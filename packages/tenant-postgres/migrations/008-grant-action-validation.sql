CREATE FUNCTION foundation.valid_action_set(input_actions text[])
RETURNS boolean LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog
AS $fn$
 SELECT array_ndims(input_actions)=1 AND cardinality(input_actions)>0
   AND count(*)=count(action) AND count(DISTINCT action)=count(*)
   AND COALESCE(bool_and(action<>'' AND action<>'*' AND action !~ '^[[:space:]]|[[:space:]]$'),false)
 FROM unnest(input_actions) AS items(action)
$fn$;
ALTER TABLE foundation.access_grant DROP CONSTRAINT access_grant_actions_check;
ALTER TABLE foundation.access_grant ADD CONSTRAINT access_grant_actions_check CHECK(foundation.valid_action_set(actions));
