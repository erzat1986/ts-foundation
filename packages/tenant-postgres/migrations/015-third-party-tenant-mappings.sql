CREATE TABLE foundation.third_party_tenant_mapping (
 id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128 AND btrim(id)=id),
 tenant_id text NOT NULL REFERENCES foundation.tenant(id),
 system_code text NOT NULL CHECK (length(system_code) BETWEEN 1 AND 128 AND btrim(system_code)=system_code),
 system_name text CHECK (system_name IS NULL OR length(system_name)<=500),
 parameter_name text CHECK (parameter_name IS NULL OR length(parameter_name)<=500),
 external_tenant_id text CHECK (external_tenant_id IS NULL OR length(external_tenant_id)<=500),
 external_tenant_code text CHECK (external_tenant_code IS NULL OR length(external_tenant_code)<=500),
 external_tenant_name text CHECK (external_tenant_name IS NULL OR length(external_tenant_name)<=500),
 state text NOT NULL CHECK (state IN ('ACTIVE','INACTIVE')),
 version integer NOT NULL CHECK (version>0),
 UNIQUE(tenant_id,system_code)
);
CREATE INDEX third_party_tenant_mapping_effective ON foundation.third_party_tenant_mapping(system_code,tenant_id) WHERE state='ACTIVE';
