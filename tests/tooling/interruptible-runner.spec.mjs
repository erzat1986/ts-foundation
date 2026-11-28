import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createInterruptibleRunner } from '../../scripts/interruptible-runner.mjs';

function fakeSpawn() {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 1001;
    child.kill = signal => {
      child.killed = signal;
      queueMicrotask(() => child.emit('close', null, signal));
      return true;
    };
    children.push(child);
    return child;
  };
  return { children, spawn };
}

test('interrupt cancels all active work children and rejects new work', async () => {
  const fake = fakeSpawn();
  const runner = createInterruptibleRunner(fake.spawn);
  const tasks = [runner.run('docker', ['info']), runner.run('docker', ['port'])];
  runner.interrupt('SIGINT');
  assert.deepEqual(fake.children.map(child => child.killed), ['SIGTERM', 'SIGTERM']);
  await Promise.all(tasks.map(task => assert.rejects(task, /AI_INTEGRATION_INTERRUPTED:SIGINT/)));
  await assert.rejects(runner.run('docker', ['ps']), /AI_INTEGRATION_INTERRUPTED:SIGINT/);
});

test('interrupt terminates a Unix process group so spawned descendants are included', async () => {
  const fake = fakeSpawn();
  const spawnOptions = [];
  const spawn = (command, args, options) => {
    spawnOptions.push({ command, args, options });
    return fake.spawn(command, args, options);
  };
  const signals = [];
  const runner = createInterruptibleRunner(spawn, {
    platform: 'linux',
    killProcess(pid, signal) {
      signals.push([pid, signal]);
      fake.children[0]?.emit('close', null, signal);
    },
  });
  const task = runner.run('node', ['parent-with-child']);
  runner.interrupt('SIGINT');
  assert.equal(spawnOptions[0]?.options.detached, true);
  assert.deepEqual(signals, [[-1001, 'SIGTERM']]);
  await assert.rejects(task, /AI_INTEGRATION_INTERRUPTED:SIGINT/);
});

test('interrupt actually stops a spawned grandchild process on Unix', async t => {
  if (process.platform !== 'linux') return t.skip('POSIX process-group signaling is supported and verified on Linux');
  const directory = mkdtempSync(join(tmpdir(), 'tenant-runner-process-tree-'));
  const pidPath = join(directory, 'grandchild.pid');
  let grandchildPid;
  t.after(() => {
    if (grandchildPid) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const source = `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));
setInterval(() => {}, 1000);`;
  const runner = createInterruptibleRunner();
  const running = runner.run(process.execPath, ['-e', source], { capture: true, label: 'process tree' });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { grandchildPid = Number(readFileSync(pidPath, 'utf8')); break; }
    catch { await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0, 'child process must report its descendant PID');
  runner.interrupt('SIGINT');
  await assert.rejects(running, /AI_INTEGRATION_INTERRUPTED:SIGINT/);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { process.kill(grandchildPid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`descendant ${grandchildPid} survived interruption`);
});

test('cleanup child is allowed after cancellation and is not killed by another signal', async () => {
  const fake = fakeSpawn();
  const runner = createInterruptibleRunner(fake.spawn);
  runner.interrupt('SIGINT');
  await assert.rejects(runner.run('docker', ['ps']), /AI_INTEGRATION_INTERRUPTED:SIGINT/);
  assert.equal(fake.children.length, 0);
  const cleanup = runner.run('docker', ['compose', 'down', '--volumes'], { cleanup: true });
  runner.interrupt('SIGTERM');
  assert.equal(fake.children[0]?.killed, undefined);
  fake.children[0]?.emit('close', 0, null);
  await cleanup;
  assert.equal(runner.interrupted, 'SIGINT');
});

test('runner redacts captured subprocess output before forwarding inherited-style logs', async () => {
  const fake = fakeSpawn();
  const runner = createInterruptibleRunner(fake.spawn);
  let forwarded = '';
  const originalWrite = process.stdout.write;
  process.stdout.write = function (chunk) { forwarded += String(chunk); return true; };
  try {
    const task = runner.run('docker', ['compose'], { redact: value => value.replaceAll('secret-value', '[REDACTED]') });
    fake.children[0]?.stdout.write('password=secret-');
    fake.children[0]?.stdout.write('value\n');
    fake.children[0]?.emit('close', 0, null);
    await task;
  } finally { process.stdout.write = originalWrite; }
  assert.equal(forwarded, 'password=[REDACTED]\n');
});
