ALTER TABLE foundation.third_party_tenant_mapping
  ADD CONSTRAINT third_party_tenant_mapping_active_external_id_check
  CHECK (state <> 'ACTIVE' OR (
    external_tenant_id IS NOT NULL AND length(external_tenant_id) BETWEEN 1 AND 500
    AND external_tenant_id = btrim(external_tenant_id)
  )) NOT VALID;

-- 分阶段校验可减少加约束时的锁影响；迁移完成前仍必须证明所有历史行满足新合同。
ALTER TABLE foundation.third_party_tenant_mapping
  VALIDATE CONSTRAINT third_party_tenant_mapping_active_external_id_check;
