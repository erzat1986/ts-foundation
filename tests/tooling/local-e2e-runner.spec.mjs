import assert from 'node:assert/strict';
import { test } from 'node:test';
import { npmInvocation } from '../../scripts/npm-invocation.mjs';

test('local E2E runner invokes the current Node process with npm CLI path', () => {
  const npmCli = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
  assert.deepEqual(npmInvocation(['run', 'build'], { npm_execpath: npmCli }), {
    command: process.execPath,
    args: [npmCli, 'run', 'build'],
  });
});

test('local E2E runner reports a clear error outside an npm lifecycle', () => {
  assert.throws(() => npmInvocation(['run', 'build'], {}), /LOCAL_E2E_NPM_EXEC_PATH_MISSING/);
});
