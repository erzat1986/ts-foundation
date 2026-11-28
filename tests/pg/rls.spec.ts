import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { runScopedTransaction } from '../../packages/tenant-postgres/src/data-scope.js';
import { createPgFixture } from './fixture.js';

test('shared database transactions isolate tenant rows and clear scope after rollback', async () => {
  const fixture = await createPgFixture();
  const appRole = 'app_' + fixture.pool.options.database;
  let app: Pool | undefined;
  try {
    await fixture.pool.query(`
      CREATE ROLE ${appRole} LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE TABLE public.scoped_orders (tenant_id text NOT NULL, id text NOT NULL, value text NOT NULL,
        PRIMARY KEY (tenant_id,id));
      INSERT INTO public.scoped_orders VALUES ('tenant-a','same','A'),('tenant-b','same','B'),('tenant-b','b-only','B2');
      ALTER TABLE public.scoped_orders ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.scoped_orders FORCE ROW LEVEL SECURITY;
      CREATE POLICY orders_scope ON public.scoped_orders
        USING (tenant_id = NULLIF(current_setting('foundation.tenant_id', true), ''))
        WITH CHECK (tenant_id = NULLIF(current_setting('foundation.tenant_id', true), ''));
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.scoped_orders TO ${appRole};
    `);
    await fixture.pool.query(readFileSync('packages/tenant-postgres/migrations/data-plane/001-effect-commit.sql', 'utf8'));
    await fixture.pool.query(`GRANT USAGE ON SCHEMA foundation_data TO ${appRole};
      GRANT INSERT ON foundation_data.effect_commit TO ${appRole}`);
    app = new Pool({ ...fixture.pool.options, user: appRole, max: 1 });
    const before = (await app.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
    const failedWrite = new Error('force rollback');
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'WRITE', new AbortController().signal, async query => {
      assert.deepEqual((await query("SELECT value FROM public.scoped_orders WHERE id='same'")).rows, [{ value: 'A' }]);
      assert.deepEqual((await query("SELECT value FROM public.scoped_orders WHERE id=ANY(ARRAY['same','b-only'])")).rows, [{ value: 'A' }]);
      assert.equal((await query("UPDATE public.scoped_orders SET value='changed' WHERE tenant_id='tenant-b'")).rowCount, 0);
      assert.equal((await query("DELETE FROM public.scoped_orders WHERE tenant_id='tenant-b'")).rowCount, 0);
      await query("INSERT INTO public.scoped_orders VALUES ('tenant-a','new','pending')");
      throw failedWrite;
    }, { effectId: 'rolled-back-effect', routeId: 'route-a', sourceId: 'source-a', version: 1 }), failedWrite);
    assert.deepEqual((await app.query("SELECT pg_backend_pid() AS pid, NULLIF(current_setting('foundation.tenant_id',true),'') AS scope")).rows,
      [{ pid: before, scope: null }]);
    await runScopedTransaction(app, 'tenant-a', 'WRITE', new AbortController().signal, async query => {
      await query("INSERT INTO public.scoped_orders VALUES ('tenant-a','committed','done')");
    }, { effectId: 'committed-effect', routeId: 'route-a', sourceId: 'source-a', version: 1 });
    assert.deepEqual((await fixture.pool.query('SELECT effect_id,tenant_id FROM foundation_data.effect_commit')).rows,
      [{ effect_id: 'committed-effect', tenant_id: 'tenant-a' }]);
    assert.equal((await fixture.pool.query("SELECT value FROM public.scoped_orders WHERE id='committed'")).rows[0]?.value, 'done');
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'WRITE', new AbortController().signal,
      async query => { await query('SELECT 1'); },
      { effectId: 'no-write-effect', routeId: 'route-a', sourceId: 'source-a', version: 1 }), { code: 'INVALID_INPUT' });
    assert.equal((await fixture.pool.query("SELECT 1 FROM foundation_data.effect_commit WHERE effect_id='no-write-effect'")).rowCount, 0);
    let duplicateCallbackRan = false;
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'WRITE', new AbortController().signal, async query => {
      duplicateCallbackRan = true;
      await query("INSERT INTO public.scoped_orders VALUES ('tenant-a','duplicate-effect','must roll back')");
    }, { effectId: 'committed-effect', routeId: 'route-a', sourceId: 'source-a', version: 1 }), /IDEMPOTENCY_CONFLICT/);
    assert.equal(duplicateCallbackRan, true);
    assert.equal((await fixture.pool.query("SELECT 1 FROM public.scoped_orders WHERE id='duplicate-effect'")).rowCount, 0);
    const controller = new AbortController();
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'WRITE', controller.signal, query =>
      query("INSERT INTO public.scoped_orders VALUES ('tenant-b','other','denied')")), /row-level security/);
    await runScopedTransaction(app, 'tenant-b', 'READ', controller.signal, async query => {
      assert.deepEqual((await query("SELECT value FROM public.scoped_orders WHERE id='same'")).rows, [{ value: 'B' }]);
      assert.equal((await query("SELECT * FROM public.scoped_orders WHERE id='new'")).rowCount, 0);
    });
    await fixture.pool.query(`CREATE TABLE public.app_acl_unprotected (tenant_id text NOT NULL);
      GRANT SELECT,UPDATE ON public.app_acl_unprotected TO ${appRole}`);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('direct ACL access to an unprotected table must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query(`REVOKE SELECT,UPDATE ON public.app_acl_unprotected FROM ${appRole}; DROP TABLE public.app_acl_unprotected`);
    await fixture.pool.query(`CREATE TABLE public.public_acl_unprotected (tenant_id text NOT NULL);
      GRANT SELECT ON public.public_acl_unprotected TO PUBLIC`);
    assert.equal((await fixture.pool.query(
      `SELECT has_table_privilege($1,'public.public_acl_unprotected','SELECT') AS can_select`, [appRole],
    )).rows[0]?.can_select, true);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('PUBLIC table privileges on an unprotected table must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query('DROP TABLE public.public_acl_unprotected');
    await fixture.pool.query(`CREATE TABLE public.column_acl_unprotected (tenant_id text NOT NULL, value text NOT NULL);
      GRANT SELECT(value) ON public.column_acl_unprotected TO ${appRole}`);
    assert.deepEqual((await fixture.pool.query(
      `SELECT has_table_privilege($1,'public.column_acl_unprotected','SELECT') AS table_select,
              has_any_column_privilege($1,'public.column_acl_unprotected','SELECT') AS column_select`, [appRole],
    )).rows[0], { table_select: false, column_select: true });
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('column-level SELECT on an unprotected table must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query(`REVOKE SELECT(value) ON public.column_acl_unprotected FROM ${appRole};
      GRANT SELECT(value) ON public.column_acl_unprotected TO PUBLIC`);
    assert.equal((await fixture.pool.query(
      `SELECT has_any_column_privilege($1,'public.column_acl_unprotected','SELECT') AS column_select`, [appRole],
    )).rows[0]?.column_select, true);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('PUBLIC column-level SELECT on an unprotected table must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query(`REVOKE SELECT(value) ON public.column_acl_unprotected FROM PUBLIC;
      GRANT UPDATE(value) ON public.column_acl_unprotected TO ${appRole}`);
    assert.deepEqual((await fixture.pool.query(
      `SELECT has_table_privilege($1,'public.column_acl_unprotected','UPDATE') AS table_update,
              has_any_column_privilege($1,'public.column_acl_unprotected','UPDATE') AS column_update`, [appRole],
    )).rows[0], { table_update: false, column_update: true });
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'WRITE', controller.signal, async () => {
      assert.fail('column-level UPDATE on an unprotected table must be rejected');
    }), /FORBIDDEN/);
    const inheritedRole = `column_update_${fixture.pool.options.database}`;
    await fixture.pool.query(`REVOKE UPDATE(value) ON public.column_acl_unprotected FROM ${appRole};
      CREATE ROLE ${inheritedRole} NOLOGIN;
      GRANT UPDATE(value) ON public.column_acl_unprotected TO ${inheritedRole};
      GRANT ${inheritedRole} TO ${appRole}`);
    assert.equal((await fixture.pool.query(
      `SELECT has_any_column_privilege($1,'public.column_acl_unprotected','UPDATE') AS column_update`, [appRole],
    )).rows[0]?.column_update, true);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'WRITE', controller.signal, async () => {
      assert.fail('inherited column-level UPDATE on an unprotected table must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query(`REVOKE ${inheritedRole} FROM ${appRole};
      REVOKE UPDATE(value) ON public.column_acl_unprotected FROM ${inheritedRole};
      DROP ROLE ${inheritedRole};
      DROP TABLE public.column_acl_unprotected`);
    await fixture.pool.query('GRANT CREATE ON SCHEMA public TO PUBLIC');
    assert.equal((await fixture.pool.query(
      `SELECT has_schema_privilege($1,'public','CREATE') AS can_create`, [appRole],
    )).rows[0]?.can_create, true);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('PUBLIC CREATE on a user schema must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await fixture.pool.query(`GRANT CREATE ON SCHEMA public TO ${appRole}`);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('CREATE privilege on a user schema must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query(`REVOKE CREATE ON SCHEMA public FROM ${appRole}`);
    await fixture.pool.query(`CREATE TABLE public.app_owned_orders (tenant_id text NOT NULL);
      ALTER TABLE public.app_owned_orders OWNER TO ${appRole};
      ALTER TABLE public.app_owned_orders ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.app_owned_orders FORCE ROW LEVEL SECURITY;`);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('an application role owning a table must be rejected even when RLS is forced');
    }), /FORBIDDEN/);
    await fixture.pool.query('DROP TABLE public.app_owned_orders');
    await fixture.pool.query(`CREATE TABLE public.app_owned_unprotected_orders (tenant_id text NOT NULL);
      ALTER TABLE public.app_owned_unprotected_orders OWNER TO ${appRole}`);
    assert.equal((await fixture.pool.query(
      `SELECT has_table_privilege($1, 'public.app_owned_unprotected_orders', 'TRUNCATE') AS can_truncate`, [appRole],
    )).rows[0]?.can_truncate, true);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('an application role owning a table without RLS must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query('DROP TABLE public.app_owned_unprotected_orders');
    await fixture.pool.query(`ALTER ROLE ${appRole} CREATEDB`);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('an application role with CREATEDB must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query(`ALTER ROLE ${appRole} NOCREATEDB; GRANT pg_read_server_files TO ${appRole}`);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('a role inheriting pg_read_server_files must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query(`REVOKE pg_read_server_files FROM ${appRole}`);
    await fixture.pool.query(`GRANT TEMPORARY ON DATABASE ${fixture.pool.options.database} TO ${appRole}`);
    assert.equal((await fixture.pool.query(
      `SELECT has_database_privilege($1,current_database(),'TEMPORARY') AS can_temp`, [appRole],
    )).rows[0]?.can_temp, true);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('an application role with database TEMPORARY must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query(`REVOKE TEMPORARY ON DATABASE ${fixture.pool.options.database} FROM ${appRole}`);
    await fixture.pool.query(`CREATE FUNCTION public.app_security_definer_probe() RETURNS integer
      LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`);
    assert.equal((await fixture.pool.query(
      `SELECT has_function_privilege($1,'public.app_security_definer_probe()','EXECUTE') AS can_execute`, [appRole],
    )).rows[0]?.can_execute, true);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('an executable user-schema SECURITY DEFINER function must make the role ineligible');
    }), /FORBIDDEN/);
    await fixture.pool.query('DROP FUNCTION public.app_security_definer_probe()');
    const inheritedOwner = `owner_${fixture.pool.options.database}`;
    await fixture.pool.query(`CREATE ROLE ${inheritedOwner} NOLOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE TABLE public.inherited_owner_orders (tenant_id text NOT NULL);
      ALTER TABLE public.inherited_owner_orders OWNER TO ${inheritedOwner};
      GRANT ${inheritedOwner} TO ${appRole}`);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('an application role inheriting ownership of an unprotected table must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query(`DROP TABLE public.inherited_owner_orders; REVOKE ${inheritedOwner} FROM ${appRole}; DROP ROLE ${inheritedOwner}`);
    await fixture.pool.query(`CREATE VIEW public.app_owned_orders_view AS SELECT * FROM public.scoped_orders;
      ALTER VIEW public.app_owned_orders_view OWNER TO ${appRole}`);
    await assert.rejects(runScopedTransaction(app, 'tenant-a', 'READ', controller.signal, async () => {
      assert.fail('an application role owning a user view must be rejected');
    }), /FORBIDDEN/);
    await fixture.pool.query('DROP VIEW public.app_owned_orders_view');
  } finally {
    await app?.end();
    await fixture.pool.query(`DROP OWNED BY ${appRole}; DROP ROLE ${appRole}`);
    await fixture.close();
  }
});
