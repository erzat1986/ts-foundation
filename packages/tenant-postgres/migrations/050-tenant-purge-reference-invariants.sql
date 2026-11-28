BEGIN;

-- 复合外键将确认记录、清理工作流和快照锁定到同一租户与版本/发起者身份。
ALTER TABLE foundation.tenant_purge_confirmation
  ADD CONSTRAINT tenant_purge_confirmation_reference_unique
    UNIQUE(id,tenant_id,expected_tenant_version,actor_subject_id,actor_session_ref),
  ADD CONSTRAINT tenant_purge_confirmation_consumed_workflow_scope_fk
    FOREIGN KEY(consumed_workflow_id,tenant_id) REFERENCES foundation.workflow(id,tenant_id) ON DELETE RESTRICT;

ALTER TABLE foundation.tenant_purge_workflow
  ADD CONSTRAINT tenant_purge_workflow_reference_unique UNIQUE(workflow_id,tenant_id),
  ADD CONSTRAINT tenant_purge_workflow_confirmation_scope_fk
    FOREIGN KEY(confirmation_id,tenant_id,expected_tenant_version,initiator_subject_id,initiator_session_ref)
    REFERENCES foundation.tenant_purge_confirmation(id,tenant_id,expected_tenant_version,actor_subject_id,actor_session_ref)
    ON DELETE RESTRICT;

ALTER TABLE foundation.tenant_purge_secret_snapshot
  ADD CONSTRAINT tenant_purge_secret_snapshot_workflow_scope_fk
    FOREIGN KEY(workflow_id,tenant_id) REFERENCES foundation.tenant_purge_workflow(workflow_id,tenant_id) ON DELETE RESTRICT;

ALTER TABLE foundation.tenant_purge_tombstone
  ADD CONSTRAINT tenant_purge_tombstone_workflow_scope_fk
    FOREIGN KEY(workflow_id,tenant_id) REFERENCES foundation.tenant_purge_workflow(workflow_id,tenant_id) ON DELETE RESTRICT;

COMMIT;
