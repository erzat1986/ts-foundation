-- 在每个目标业务库以独立迁移角色执行。
-- 将示例角色名替换为宿主实际配置的非所有者、非超级用户、无 BYPASSRLS 角色。
-- GRANT USAGE ON SCHEMA foundation_data TO app_writer, effect_reader;
-- GRANT INSERT ON foundation_data.effect_commit TO app_writer;
-- GRANT SELECT ON foundation_data.effect_commit TO effect_reader;
-- 此租户设置由受信宿主事务写入，不能用于运行来自终端用户的任意 SQL。
-- GUC不是认证凭据；能写入的应用角色属于受信宿主边界，可伪造其可见范围内的证据，不能将数据库角色暴露给租户用户。
-- 业务表应启用适用的租户策略；若应用角色拥有启用RLS的表，必须先设置 FORCE ROW LEVEL SECURITY。

CREATE SCHEMA foundation_data;

CREATE TABLE foundation_data.effect_commit (
  effect_id text PRIMARY KEY CHECK (length(effect_id) BETWEEN 1 AND 128),
  tenant_id text NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  route_id text NOT NULL CHECK (length(route_id) BETWEEN 1 AND 128),
  source_id text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 128),
  route_version integer NOT NULL CHECK (route_version > 0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE foundation_data.effect_commit ENABLE ROW LEVEL SECURITY;
ALTER TABLE foundation_data.effect_commit FORCE ROW LEVEL SECURITY;
CREATE POLICY effect_commit_insert ON foundation_data.effect_commit FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('foundation.tenant_id', true), ''));

-- SELECT 权限由宿主单独授予对账角色；业务角色仅需 INSERT。
CREATE POLICY effect_commit_select ON foundation_data.effect_commit FOR SELECT
  USING (tenant_id = NULLIF(current_setting('foundation.tenant_id', true), ''));
