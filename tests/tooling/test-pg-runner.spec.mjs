import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test('PostgreSQL runner stops at the first failed spec and preserves its exit status', () => {
  const root = resolve(new URL('../..', import.meta.url).pathname);
  const fixture = mkdtempSync(join(tmpdir(), 'tsf-pg-runner-'));
  try {
    mkdirSync(join(fixture, 'scripts'), { recursive: true });
    mkdirSync(join(fixture, 'tests', 'pg'), { recursive: true });
    mkdirSync(join(fixture, 'bin'), { recursive: true });
    symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir');
    for (const file of ['test-pg.mjs', 'postgres-readiness.mjs']) {
      writeFileSync(join(fixture, 'scripts', file), readFileSync(join(root, 'scripts', file)));
    }
    writeFileSync(join(fixture, 'bin', 'docker'), '#!/bin/sh\ncase "$*" in *psql*) echo stable-postmaster;; esac\nexit 0\n');
    chmodSync(join(fixture, 'bin', 'docker'), 0o700);
    writeFileSync(join(fixture, 'tests', 'pg', '001-fails.spec.ts'), `
      import { appendFileSync } from 'node:fs';
      import test from 'node:test';
      appendFileSync(process.env.PG_TEST_MARKER, 'first\\n');
      test('synthetic first failure', () => { throw new Error('FIRST_SPEC_FAILED'); });
    `);
    writeFileSync(join(fixture, 'tests', 'pg', '002-after.spec.ts'), `
      import { appendFileSync } from 'node:fs';
      import test from 'node:test';
      appendFileSync(process.env.PG_TEST_MARKER, 'second\\n');
      test('must not run after a failed spec', () => {});
    `);

    const marker = join(fixture, 'order.log');
    const result = spawnSync(process.execPath, ['scripts/test-pg.mjs'], {
      cwd: fixture,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${join(fixture, 'bin')}:${process.env.PATH}`, PG_TEST_MARKER: marker },
    });
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.equal(readFileSync(marker, 'utf8'), 'first\n');
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
