const PROJECT = /^[a-z][a-z0-9-]{0,62}$/;

export function composeProjectArgs(project, file) {
  if (!PROJECT.test(project) || typeof file !== 'string' || file.length === 0) throw new Error('COMPOSE_PROJECT_INPUT_INVALID');
  return ['compose', '-p', project, '-f', file];
}

/** Always removes only the named temporary project and its own volumes. */
export async function withComposeProject(project, file, run, work) {
  const base = composeProjectArgs(project, file);
  let result;
  let primaryError;
  let hasPrimaryError = false;
  try {
    result = await work(base);
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
  }
  try {
    await run('docker', [...base, 'down', '--volumes', '--remove-orphans']);
  } catch (cleanupError) {
    if (!hasPrimaryError) throw cleanupError;
    throw new AggregateError([primaryError, cleanupError], 'Compose workload and cleanup both failed', { cause: primaryError });
  }
  if (hasPrimaryError) throw primaryError;
  return result;
}
