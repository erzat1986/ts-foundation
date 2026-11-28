import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';

const repository = resolve(import.meta.dirname, '../..');

test('runtime role password reaches psql through environment, not argv', t => {
  const directory = mkdtempSync(join(tmpdir(), 'tenant-runtime-init-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const capture = join(directory, 'psql-args');
  const psql = join(directory, 'psql');
  writeFileSync(psql, '#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE_ARGS"\nprintf "%s" "$EXAMPLE_RUNTIME_PASSWORD" > "$CAPTURE_ENV"\n');
  chmodSync(psql, 0o755);
  const result = spawnSync('sh', ['examples/nest-postgres/init-runtime.sh'], {
    cwd: repository,
    env: { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH}`, CAPTURE_ARGS: capture,
      CAPTURE_ENV: `${capture}.env`, EXAMPLE_RUNTIME_PASSWORD: 'opaque-runtime-password', POSTGRES_USER: 'postgres', POSTGRES_DB: 'sample' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const args = readFileSync(capture, 'utf8');
  assert.doesNotMatch(args, /runtime_password=|opaque-runtime-password/);
  assert.equal(readFileSync(`${capture}.env`, 'utf8'), 'opaque-runtime-password');
  const sql = readFileSync(join(repository, 'examples/nest-postgres/init-runtime.sql'), 'utf8');
  assert.match(sql, /^\\getenv runtime_password EXAMPLE_RUNTIME_PASSWORD$/m);
  assert.match(sql, /PASSWORD :'runtime_password'/);
});
