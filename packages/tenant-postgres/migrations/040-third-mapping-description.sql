ALTER TABLE foundation.third_party_tenant_mapping
  ADD COLUMN description text CHECK (description IS NULL OR length(description)<=2000),
  ADD COLUMN secret_configured boolean NOT NULL DEFAULT false;

CREATE FUNCTION foundation.sync_third_mapping_secret_configured() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE mapping_id text;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.owner_kind<>'THIRD_PARTY_MAPPING' THEN RETURN OLD; END IF;
    mapping_id:=OLD.owner_id;
  ELSE
    IF NEW.owner_kind<>'THIRD_PARTY_MAPPING' THEN RETURN NEW; END IF;
    mapping_id:=NEW.owner_id;
  END IF;
  UPDATE foundation.third_party_tenant_mapping m SET secret_configured=EXISTS(
    SELECT 1 FROM foundation.secret_binding b
    WHERE b.owner_kind='THIRD_PARTY_MAPPING' AND b.owner_id=mapping_id AND b.owner_slot='runtime'
  ) WHERE m.id=mapping_id;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER third_mapping_secret_presence AFTER INSERT OR UPDATE OR DELETE ON foundation.secret_binding
FOR EACH ROW EXECUTE FUNCTION foundation.sync_third_mapping_secret_configured();

-- Install the trigger before backfill so concurrent binding changes are covered.
UPDATE foundation.third_party_tenant_mapping m SET secret_configured=EXISTS(
  SELECT 1 FROM foundation.secret_binding b
  WHERE b.owner_kind='THIRD_PARTY_MAPPING' AND b.owner_id=m.id AND b.owner_slot='runtime'
);
