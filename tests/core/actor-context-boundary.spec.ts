import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as ts from 'typescript';
import { snapshotActorContext } from '../../packages/tenant-core/src/application/actor-context.js';

test('actor snapshot preserves an already-frozen trusted context identity', () => {
  const trusted = Object.freeze({ subjectId: 'admin-subject', sessionRef: 'admin-session', identityVersion: 1,
    verifiedAt: '2026-11-27T00:00:00.000Z', selectedTenantId: null });
  assert.equal(snapshotActorContext(trusted), trusted);
});

test('actor snapshot isolates mutable contexts in a frozen copy', () => {
  const mutable = { subjectId: 'admin-subject', sessionRef: 'admin-session', identityVersion: 1,
    verifiedAt: '2026-11-27T00:00:00.000Z', selectedTenantId: null };
  const snapshot = snapshotActorContext(mutable);
  mutable.subjectId = 'changed-subject';
  assert.equal(snapshot.subjectId, 'admin-subject');
  assert.equal(Object.isFrozen(snapshot), true);
});

test('every public Core method receiving TenantContext snapshots it at entry', () => {
  const directory = resolve(process.cwd(), 'packages/tenant-core/src/application');
  const violations: string[] = [];
  for (const file of readdirSync(directory).filter(name => name.endsWith('.ts'))) {
    const source = ts.createSourceFile(file, readFileSync(join(directory, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && node.name) {
        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member) || !member.body || member.modifiers?.some(modifier =>
            modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword)) continue;
          const receivesTenantContext = member.parameters.some(parameter => parameter.name.getText(source) === 'actor' &&
            parameter.type && ts.isTypeReferenceNode(parameter.type) && ts.isIdentifier(parameter.type.typeName) &&
            parameter.type.typeName.text === 'TenantContext');
          if (!receivesTenantContext) continue;
          const firstStatement = member.body.statements[0]?.getText(source) ?? '';
          if (!/snapshot(?:TenantContext|Actor|ActorContext)\s*\(\s*actor\s*\)/.test(firstStatement)) {
            violations.push(`${file}:${member.name.getText(source)}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual(violations, []);
});
