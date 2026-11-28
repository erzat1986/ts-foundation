import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { createPgFixture } from './fixture.js';

const fixture=await createPgFixture();
after(()=>fixture.close());

test('Nest/PostgreSQL business schema script is safe to reapply',async()=>{
  const database=`tf_${randomUUID().replaceAll('-','')}`;
  fixture.trackDatabase(database);
  await fixture.admin.query(`CREATE DATABASE "${database}"`);
  const client=new Client(fixture.adminConfig(database));
  try{
    await client.connect();
    const script=readFileSync('examples/nest-postgres/src/tenant-business.sql','utf8');
    await client.query(script);
    await client.query(script);
    const policies=await client.query<{tablename:string;policyname:string}>(`SELECT tablename,policyname FROM pg_policies
      WHERE schemaname='foundation_data' ORDER BY tablename,policyname`);
    assert.deepEqual(policies.rows,[
      {tablename:'example_file',policyname:'example_file_tenant_scope'},
      {tablename:'example_order',policyname:'example_order_tenant_scope'},
    ]);
  }finally{await client.end();}
});
