CREATE TABLE foundation.data_route (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128 AND btrim(id) = id),
  binding_id text NOT NULL UNIQUE REFERENCES foundation.datasource_binding(id),
  binding_version bigint NOT NULL CHECK (binding_version BETWEEN 1 AND 9007199254740991),
  source_id text NOT NULL,
  source_category text GENERATED ALWAYS AS ('DATASOURCE'::text) STORED,
  matched_rule text NOT NULL CHECK (matched_rule IN ('EXACT','TENANT_DEFAULT','MODULE_DEFAULT')),
  version integer NOT NULL CHECK (version > 0),
  FOREIGN KEY (source_category, source_id) REFERENCES foundation.registry_node(category, id)
);
