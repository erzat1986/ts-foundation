/** Invoke npm through the active Node runtime so Windows does not need to spawn npm.cmd. */
export function npmInvocation(args, environment = process.env) {
  const npmCli = environment['npm_execpath'];
  if (typeof npmCli !== 'string' || npmCli.length === 0) throw new Error('LOCAL_E2E_NPM_EXEC_PATH_MISSING');
  return { command: process.execPath, args: [npmCli, ...args] };
}
