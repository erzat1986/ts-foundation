import type { Pool } from 'pg';

export interface ExampleServerApplication {
  listen(port?: number): Promise<string>;
  close(): Promise<void>;
}

/** 启动失败时先关闭已构造的Nest应用，再关闭控制面连接池。 */
export async function createAndListenExampleApplication<T extends ExampleServerApplication>(
  pool: Pick<Pool, 'end'>,
  create: () => Promise<T>,
  port: number,
): Promise<{ readonly application: T; readonly url: string }> {
  let application: T | undefined;
  try {
    application = await create();
    return { application, url: await application.listen(port) };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (application) {
      try { await application.close(); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    }
    try { await pool.end(); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'EXAMPLE_STARTUP_CLEANUP_FAILED', { cause: error });
    }
    throw error;
  }
}
