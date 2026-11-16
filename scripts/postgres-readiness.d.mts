export interface PostgresReadinessOptions {
  timeoutMs?: number;
  intervalMs?: number;
  stableReads?: number;
  sleep?: (milliseconds: number) => Promise<void>;
}

export function waitForStablePostgres(probe: () => Promise<string | null> | string | null, options?: PostgresReadinessOptions): Promise<void>;
