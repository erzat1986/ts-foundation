import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

test('supported deleted binding audit ownership is captured from durable outbox payload in either insert order', async () => {
  const tenantId = 'audit-outbox-scope';
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,'audit','PURGED','READY','SHARED',1)", [tenantId]);
  const writePair = async (eventId: string, auditFirst: boolean) => {
    const audit = () => fixture.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
      VALUES($1,$2,1,'actor','module-route.binding.created',$1,clock_timestamp())`, [eventId, `datasource-binding:deleted-${eventId}`]);
    const outbox = () => fixture.pool.query(`INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at)
      VALUES($1,$2,1,'module-route.binding.created',jsonb_build_object('tenantId',$3::text),clock_timestamp())`,
    [eventId, `datasource-binding:deleted-${eventId}`, tenantId]);
    if (auditFirst) { await audit(); await outbox(); } else { await outbox(); await audit(); }
  };
  await writePair('audit-outbox-first', false);
  await writePair('audit-outbox-last', true);
  const scopes = await fixture.pool.query('SELECT event_id FROM foundation.audit_tenant_scope WHERE tenant_id=$1 ORDER BY event_id', [tenantId]);
  assert.deepEqual(scopes.rows, [{ event_id: 'audit-outbox-first' }, { event_id: 'audit-outbox-last' }]);
});
