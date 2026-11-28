export type AsyncClose = () => Promise<void>;

/** Run every cleanup action in order and retain the original operation error. */
export async function withE2ECleanup<T>(work: () => Promise<T>, cleanup: readonly AsyncClose[]): Promise<T> {
  let result: T | undefined;
  let failed = false;
  let failure: unknown;
  try { result = await work(); } catch (error) { failed = true; failure = error; }
  for (const close of cleanup) {
    try { await close(); } catch (error) {
      if (!failed) { failed = true; failure = error; }
    }
  }
  if (failed) throw failure;
  return result as T;
}

export function localComposeDownArgs(project: string, file = 'compose.test.yaml'): string[] {
  if (!/^tsf-tenant-e2e-[a-f0-9]{8}$/.test(project)) throw new Error('LOCAL_E2E_PROJECT_NAME_INVALID');
  if (typeof file !== 'string' || file.length === 0) throw new Error('LOCAL_E2E_COMPOSE_FILE_INVALID');
  return ['compose', '-p', project, '-f', file, 'down', '--volumes', '--remove-orphans'];
}
