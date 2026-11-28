import { spawn as spawnChild } from 'node:child_process';

export function createInterruptibleRunner(spawn = spawnChild, defaults = {}) {
  const activeChildren = new Map();
  const platform = defaults.platform ?? process.platform;
  const killProcess = defaults.killProcess ?? process.kill;
  let interrupted;

  function interrupt(signal) {
    interrupted ??= signal;
    for (const [child, cleanup] of activeChildren) {
      if (cleanup) continue;
      if (Number.isSafeInteger(child.pid) && platform === 'win32') {
        const killer = spawnChild('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
          shell: false, stdio: 'ignore', windowsHide: true,
        });
        killer.unref?.();
        child.kill('SIGTERM');
      } else if (Number.isSafeInteger(child.pid) && platform !== 'win32') {
        try { killProcess(-child.pid, 'SIGTERM'); }
        catch { child.kill('SIGTERM'); }
      } else child.kill('SIGTERM');
    }
  }

  function run(command, args, options = {}) {
    return new Promise((resolve, reject) => {
      if (interrupted && !options.cleanup) {
        reject(new Error(`AI_INTEGRATION_INTERRUPTED:${interrupted}`));
        return;
      }
      const child = spawn(command, args, {
        cwd: options.cwd ?? defaults.cwd ?? process.cwd(),
        env: options.env ?? defaults.env ?? process.env,
        shell: false,
        detached: platform !== 'win32',
        windowsHide: true,
        stdio: options.capture || typeof options.redact === 'function' ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      });
      activeChildren.set(child, options.cleanup === true);
      let stdout = '';
      let stderr = '';
      if (options.capture || typeof options.redact === 'function') {
        child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      }
      const forget = () => activeChildren.delete(child);
      child.once('error', error => { forget(); reject(error); });
      child.once('close', (code, signal) => {
        forget();
        if (!options.capture && typeof options.redact === 'function' && code === 0) {
          const safeStdout = options.redact(stdout);
          const safeStderr = options.redact(stderr);
          if (safeStdout) process.stdout.write(safeStdout);
          if (safeStderr) process.stderr.write(safeStderr);
        }
        if (code !== 0) {
          const failure = interrupted && !options.cleanup
            ? new Error(`AI_INTEGRATION_INTERRUPTED:${interrupted}`)
            : new Error(`${options.label ?? command} failed (${code ?? signal ?? 'signal'})`);
          failure.stdout = stdout;
          failure.stderr = stderr;
          reject(failure);
        } else resolve({ stdout, stderr });
      });
    });
  }

  return { run, interrupt, get interrupted() { return interrupted; } };
}
