ALTER TABLE foundation.tenant
  ADD CONSTRAINT tenant_description_max_length CHECK (length(description) <= 2000) NOT VALID;
