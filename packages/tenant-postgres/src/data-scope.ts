import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import type { TransactionQuery } from './tenant-repository.js';

const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
const DEFAULT_QUERY_DRAIN_TIMEOUT_MS = 5_000;

interface SavepointState {
  readonly name: string;
  readonly businessDml: boolean;
  readonly failureIndex: number;
}

interface QueryFailure {
  error: unknown;
  observed: boolean;
  fatal: boolean;
  recovered: boolean;
}

type SavepointCommand =
  | { readonly kind: 'SAVEPOINT' | 'ROLLBACK_TO'; readonly name: string }
  | { readonly kind: 'RELEASE'; readonly name: string };

export interface ScopedTransactionOptions {
  /** Limits this call's wait for a pooled connection; node-postgres cannot cancel its queued checkout. */
  readonly acquireTimeoutMs?: number;
  /** Applies PostgreSQL statement_timeout to every statement in this transaction. */
  readonly statementTimeoutMs?: number;
  /** Bounds draining callback queries that do not settle after callback completion. */
  readonly queryDrainTimeoutMs?: number;
}

/**
 * 宿主通过该回调运行受信业务 SQL，事务结束即收回查询入口。必须 await 每次 query；
 * 未 await 的调用会在回调结束后排空，并在失败时回滚，但调用方无法据此安全判断依赖该结果的控制流。
 * 回调不能提交/回滚外层事务，也不能修改事务/会话配置；可用SAVEPOINT恢复预期SQL错误。带effect marker时，
 * 回调须至少影响一行INSERT/UPDATE/DELETE/MERGE；标记随后在本事务提交前写入。
 * 回调是宿主信任边界：不得传入终端用户 SQL；租户 GUC 可由同连接 SQL 修改。应用角色及其成员角色
 * 不得拥有用户表、分区表、视图、物化视图或外部表，也不得有database TEMP权限；SECURITY DEFINER
 * 函数和其他宿主 SQL 能力仍由宿主审查，不能把该接口当作抵御恶意宿主 SQL 的沙箱。
 */
export async function runScopedTransaction<T>(
  pool: Pool,
  tenantId: string,
  kind: 'READ' | 'WRITE',
  signal: AbortSignal,
  work: (query: TransactionQuery) => Promise<T>,
  marker?: { readonly effectId: string; readonly routeId: string; readonly sourceId: string; readonly version: number },
  options: ScopedTransactionOptions = {},
): Promise<T> {
  if (!validIdentifier(tenantId) || (kind !== 'READ' && kind !== 'WRITE')
    || !isPool(pool) || !isAbortSignal(signal) || typeof work !== 'function'
    || !options || typeof options !== 'object'
    || (marker !== undefined && (!marker || kind !== 'WRITE' || !validIdentifier(marker.effectId)
      || !validIdentifier(marker.routeId) || !validIdentifier(marker.sourceId)
      || !Number.isSafeInteger(marker.version) || marker.version < 1 || marker.version > 2_147_483_647))
    || !validTimeout(options?.acquireTimeoutMs) || !validTimeout(options?.statementTimeoutMs)
    || !validTimeout(options?.queryDrainTimeoutMs)) {
    throw new TenantError('INVALID_INPUT');
  }
  signal.throwIfAborted();
  const acquiredClient: unknown = await connectWithTimeout(pool, options.acquireTimeoutMs, signal);
  if (!isPoolClient(acquiredClient)) {
    if (typeof acquiredClient === 'object' && acquiredClient !== null && 'release' in acquiredClient
      && typeof acquiredClient.release === 'function') acquiredClient.release(new TenantError('INVALID_INPUT'));
    throw new TenantError('INVALID_INPUT');
  }
  const client = acquiredClient;
  const statementTimeoutMs = options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  const queryDrainTimeoutMs = options.queryDrainTimeoutMs ?? DEFAULT_QUERY_DRAIN_TIMEOUT_MS;
  let active = false;
  let started = false;
  let broken = false;
  let released = false;
  let successfulBusinessDml = false;
  let drainTimedOut = false;
  const pendingQueries = new Set<Promise<unknown>>();
  const queryFailures: QueryFailure[] = [];
  const savepoints: SavepointState[] = [];
  const releaseClient = (destroy: boolean): void => {
    if (released) return;
    released = true;
    client.release(destroy);
  };
  const onError = (): void => { broken = true; };
  const onAbort = (): void => {
    broken = true;
    releaseClient(true);
  };
  client.on('error', onError);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  const trackQuery = <R extends QueryResultRow = QueryResultRow>(
    sql: string,
    pending: Promise<unknown>,
    fatal = false,
  ): Promise<R> => {
    const queryFailure: QueryFailure = { error: undefined, observed: false, fatal, recovered: false };
    pendingQueries.add(pending);
    void pending.then(
      result => {
        const results = Array.isArray(result) ? result : [result];
        if (results.some(item => typeof item === 'object' && item !== null && 'command' in item
          && ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(String(item.command))
          && 'rowCount' in item && typeof item.rowCount === 'number' && item.rowCount > 0)) {
          successfulBusinessDml = true;
        }
        const savepointCommand = analyzeSavepointCommand(sql);
        if (savepointCommand?.kind === 'ROLLBACK_TO') {
          const savepoint = [...savepoints].reverse().find(item => item.name === savepointCommand.name);
          if (savepoint) {
            for (const failure of queryFailures.slice(savepoint.failureIndex)) {
              if (!failure.fatal) failure.recovered = true;
            }
          }
        }
        applySavepointCommand(savepoints, savepointCommand, queryFailures.length, () => successfulBusinessDml,
          value => { successfulBusinessDml = value; });
        pendingQueries.delete(pending);
      },
      error => {
        pendingQueries.delete(pending);
        queryFailure.error = error;
        queryFailures.push(queryFailure);
      },
    );
    return observeQueryPromise(pending as Promise<R>, () => { queryFailure.observed = true; }, fatal);
  };
  const rejectQuery = (error: unknown): Promise<QueryResultRow> =>
    trackQuery('INVALID_CALLBACK_QUERY', Promise.reject(error), true);
  const query: TransactionQuery = <R extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) => {
    if (!active) return rejectQuery(new TenantError('TRANSACTION_CLOSED')) as Promise<R>;
    if (typeof sql !== 'string' || isUnsafeCallbackSql(sql, marker !== undefined)) {
      return rejectQuery(new TenantError('INVALID_INPUT')) as Promise<R>;
    }
    try { signal.throwIfAborted(); } catch (error) { return rejectQuery(error) as Promise<R>; }
    return trackQuery<R>(sql, client.query<R>(sql, values));
  };
  try {
    signal.throwIfAborted();
    try {
      await client.query(kind === 'READ' ? 'BEGIN READ ONLY' : 'BEGIN');
      started = true;
    } catch (error) {
      // BEGIN 可能已在服务端生效，只是响应丢失；不能把连接当成干净连接归还。
      broken = true;
      throw error;
    }
    signal.throwIfAborted();
    await client.query("SELECT set_config('statement_timeout',$1,true)", [`${statementTimeoutMs}ms`]);
    signal.throwIfAborted();
    await validatePoolRole(client);
    signal.throwIfAborted();
    await client.query("SELECT set_config('foundation.tenant_id',$1,true),set_config('row_security','on',true)", [tenantId]);
    signal.throwIfAborted();
    active = true;
    // 截止时间触发后，即使底层驱动没有因 destroy() 结束查询 Promise，也要立即停止
    // 事务控制流；回调的迟到结果仍被 Promise handler 观察，不会再提交事务。
    const result = await awaitWithAbort(Promise.resolve().then(() => work(query)), signal);
    active = false;
    if (!await drainQueries(pendingQueries, queryDrainTimeoutMs)) {
      drainTimedOut = true;
      broken = true;
      releaseClient(true);
      throw new TenantError('DATA_CONNECTION_TIMEOUT');
    }
    const unhandledQueryFailure = queryFailures.find(failure => failure.fatal || !failure.observed || !failure.recovered);
    if (unhandledQueryFailure) throw unhandledQueryFailure.error;
    signal.throwIfAborted();
    if (marker !== undefined) {
      if (!successfulBusinessDml) throw new TenantError('INVALID_INPUT');
      try {
        await client.query(
          'INSERT INTO foundation_data.effect_commit(effect_id,tenant_id,route_id,source_id,route_version) VALUES($1,$2,$3,$4,$5)',
          [marker.effectId, tenantId, marker.routeId, marker.sourceId, marker.version],
        );
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505'
          && 'constraint' in error && error.constraint === 'effect_commit_pkey') {
          throw new TenantError('IDEMPOTENCY_CONFLICT');
        }
        throw error;
      }
      signal.throwIfAborted();
    }
    // COMMIT 成功响应是事务线性化点；此后发生的取消不撤销已确认持久化的结果。
    const completed = await client.query('COMMIT').catch((cause: unknown) => {
      if (!isCommitOutcomeUnknown(cause)) throw cause;
      broken = true;
      throw Object.assign(new TenantError('UNKNOWN_EFFECT'), { cause });
    });
    if (completed.command === 'ROLLBACK') {
      throw Object.assign(new Error('PostgreSQL rolled back the transaction during COMMIT'), { code: '40000' });
    }
    if (completed.command !== 'COMMIT') {
      broken = true;
      throw new TenantError('UNKNOWN_EFFECT');
    }
    started = false;
    return result;
  } catch (error) {
    active = false;
    // 即便业务回调失败，也须等已提交给驱动的SQL完成后再回滚/归还连接。
    if (!signal.aborted && !drainTimedOut && !await drainQueries(pendingQueries, queryDrainTimeoutMs)) {
      drainTimedOut = true;
      broken = true;
      releaseClient(true);
    }
    if (started && !broken) {
      try { await client.query('ROLLBACK'); }
      catch (rollbackError) {
        broken = true;
        throw new AggregateError([error, rollbackError], 'SCOPED_TRANSACTION_ROLLBACK_FAILED', { cause: error });
      }
    }
    if (signal.aborted && !(error instanceof TenantError && error.code === 'UNKNOWN_EFFECT')) {
      throw signal.reason ?? error;
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    client.removeListener('error', onError);
    releaseClient(broken);
  }
}

async function validatePoolRole(client: PoolClient): Promise<void> {
  const identity = await client.query<{ role_name: string }>('SELECT current_user AS role_name');
  const roleName = identity.rows[0]?.role_name;
  if (typeof roleName !== 'string' || roleName.length === 0) throw new TenantError('FORBIDDEN');
  const validation = await client.query<{ eligible: boolean }>(
    `SELECT NOT role.rolsuper AND NOT role.rolbypassrls AND NOT role.rolcreaterole AND NOT role.rolcreatedb
       AND NOT role.rolreplication AND role.rolname NOT IN
         ('pg_read_server_files','pg_write_server_files','pg_execute_server_program') AND NOT EXISTS (
         SELECT 1 FROM pg_class table_entry
         JOIN pg_namespace schema_entry ON schema_entry.oid=table_entry.relnamespace
         WHERE table_entry.relowner=role.oid AND table_entry.relkind IN ('r','p','v','m','f')
           AND schema_entry.nspname NOT IN ('pg_catalog','information_schema')
       ) AND NOT EXISTS (
         SELECT 1 FROM pg_roles inherited_role
         WHERE inherited_role.oid<>role.oid AND pg_has_role(role.oid,inherited_role.oid,'MEMBER')
           AND (inherited_role.rolsuper OR inherited_role.rolbypassrls OR inherited_role.rolcreaterole
             OR inherited_role.rolcreatedb OR inherited_role.rolreplication
             OR inherited_role.rolname IN ('pg_read_server_files','pg_write_server_files','pg_execute_server_program')
             OR EXISTS (
             SELECT 1 FROM pg_class inherited_entry
             JOIN pg_namespace inherited_schema ON inherited_schema.oid=inherited_entry.relnamespace
             WHERE inherited_entry.relowner=inherited_role.oid AND inherited_entry.relkind IN ('r','p','v','m','f')
               AND inherited_schema.nspname NOT IN ('pg_catalog','information_schema')
           ))
       ) AND NOT EXISTS (
         SELECT 1 FROM pg_proc function_entry
         JOIN pg_namespace function_schema ON function_schema.oid=function_entry.pronamespace
         WHERE function_schema.nspname NOT IN ('pg_catalog','information_schema') AND function_entry.prosecdef
           AND has_function_privilege(role.oid,function_entry.oid,'EXECUTE')
       ) AND NOT has_database_privilege(role.oid,current_database(),'CREATE')
         AND NOT has_database_privilege(role.oid,current_database(),'TEMPORARY') AND NOT EXISTS (
         SELECT 1 FROM pg_namespace schema_entry CROSS JOIN pg_roles privilege_role
         WHERE schema_entry.nspname NOT IN ('pg_catalog','information_schema')
           AND (privilege_role.oid=role.oid OR pg_has_role(role.oid,privilege_role.oid,'MEMBER'))
           AND has_schema_privilege(privilege_role.oid,schema_entry.oid,'CREATE')
       ) AND NOT EXISTS (
         SELECT 1 FROM pg_class table_entry
         JOIN pg_namespace schema_entry ON schema_entry.oid=table_entry.relnamespace
         CROSS JOIN pg_roles privilege_role
         WHERE schema_entry.nspname NOT IN ('pg_catalog','information_schema')
           AND table_entry.relkind IN ('r','p','v','m','f')
           AND (privilege_role.oid=role.oid OR pg_has_role(role.oid,privilege_role.oid,'MEMBER'))
           AND (has_table_privilege(privilege_role.oid,table_entry.oid,'TRUNCATE') OR (
             (has_any_column_privilege(privilege_role.oid,table_entry.oid,'SELECT')
               OR has_any_column_privilege(privilege_role.oid,table_entry.oid,'INSERT')
               OR has_any_column_privilege(privilege_role.oid,table_entry.oid,'UPDATE')
               OR has_table_privilege(privilege_role.oid,table_entry.oid,'DELETE'))
             AND NOT (table_entry.relkind IN ('r','p') AND table_entry.relrowsecurity AND table_entry.relforcerowsecurity)
           ))
       ) AS eligible
       FROM pg_roles role WHERE role.rolname=$1`,
    [roleName],
  );
  if (validation.rows[0]?.eligible !== true) throw new TenantError('FORBIDDEN');
}

async function drainQueries(pending: Set<Promise<unknown>>, timeoutMs: number): Promise<boolean> {
  while (pending.size > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      Promise.allSettled([...pending]).then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (!drained) return false;
  }
  return true;
}

function awaitWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void operation.then(value => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    }, error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    if (signal.aborted) onAbort();
  });
}

function observeQueryPromise<T>(promise: Promise<T>, observe: () => void, fatal = false): Promise<T> {
  return new Proxy(promise, {
    get(target, property) {
      if (property === 'then') {
        return (onFulfilled: ((value: T) => unknown) | null | undefined,
          onRejected: ((reason: unknown) => unknown) | null | undefined) => {
          if (!fatal && typeof onRejected === 'function') observe();
          return observeQueryPromise(target.then(onFulfilled, onRejected), observe, fatal);
        };
      }
      if (property === 'catch') {
        return (onRejected: ((reason: unknown) => unknown) | null | undefined) => {
          if (!fatal && typeof onRejected === 'function') observe();
          return observeQueryPromise(target.catch(onRejected), observe, fatal);
        };
      }
      if (property === 'finally') return (onFinally?: (() => void) | null) =>
        observeQueryPromise(target.finally(onFinally ?? undefined), observe, fatal);
      return Reflect.get(target, property, target);
    },
  });
}

function isUnsafeCallbackSql(sql: string, protectEffectMarker: boolean): boolean {
  const statements = tokenizeSql(sql);
  const savepointActions = statements.map(parseSavepointCommand).filter((action): action is SavepointCommand => action !== undefined);
  for (const statement of statements) {
    const first = statement[0];
    const second = statement[1];
    if (['commit', 'end', 'abort', 'begin', 'call', 'do', 'execute', 'prepare'].includes(first ?? '')
      || (first === 'start' && ['transaction', 'work'].includes(second ?? ''))
      || (first === 'with' && statement.some(token => ['insert', 'update', 'delete', 'merge'].includes(token)))) return true;
    if (first === 'rollback' && parseSavepointCommand(statement) === undefined) return true;
    if (['reset', 'discard'].includes(first ?? '') || (first === 'set' && second !== 'constraints')) return true;
    if (statement.some((token, index) => (token === 'set_config'
      || (token.startsWith('identifier:') && token.slice('identifier:'.length).toLowerCase() === 'set_config'))
      && statement[index + 1] === '(')) return true;
    if (protectEffectMarker && statement.some(token => token === 'effect_commit'
      || (token.startsWith('identifier:') && token.slice('identifier:'.length).toLowerCase() === 'effect_commit'))) return true;
    if (first === 'savepoint' && parseSavepointCommand(statement) === undefined) return true;
    if (first === 'release' && parseSavepointCommand(statement) === undefined) return true;
  }
  return savepointActions.length > 0 && (savepointActions.length !== 1 || statements.length !== 1);
}

function analyzeSavepointCommand(sql: string): SavepointCommand | undefined {
  const statements = tokenizeSql(sql);
  return statements.length === 1 ? parseSavepointCommand(statements[0] ?? []) : undefined;
}

function parseSavepointCommand(tokens: readonly string[]): SavepointCommand | undefined {
  if (tokens[0] === 'savepoint' && tokens.length === 2) {
    const name = savepointName(tokens[1]);
    return name === undefined ? undefined : { kind: 'SAVEPOINT', name };
  }
  if (tokens[0] === 'release') {
    let index = 1;
    if (tokens[index] === 'savepoint') index++;
    const name = tokens.length === index + 1 ? savepointName(tokens[index]) : undefined;
    return name === undefined ? undefined : { kind: 'RELEASE', name };
  }
  if (tokens[0] === 'rollback') {
    let index = 1;
    if (tokens[index] === 'work' || tokens[index] === 'transaction') index++;
    if (tokens[index] !== 'to') return undefined;
    index++;
    if (tokens[index] === 'savepoint') index++;
    const name = tokens.length === index + 1 ? savepointName(tokens[index]) : undefined;
    return name === undefined ? undefined : { kind: 'ROLLBACK_TO', name };
  }
  return undefined;
}

function savepointName(token: string | undefined): string | undefined {
  if (token === undefined) return undefined;
  if (token.startsWith('identifier:')) return `quoted:${token.slice('identifier:'.length)}`;
  return /^[a-z_][a-z0-9_$]*$/.test(token) ? `plain:${token}` : undefined;
}

function applySavepointCommand(
  savepoints: SavepointState[],
  command: SavepointCommand | undefined,
  failureIndex: number,
  currentDml: () => boolean,
  setDml: (value: boolean) => void,
): void {
  if (!command) return;
  if (command.kind === 'SAVEPOINT') {
    savepoints.push({ name: command.name, businessDml: currentDml(), failureIndex });
    return;
  }
  let index = savepoints.length - 1;
  while (index >= 0 && savepoints[index]?.name !== command.name) index--;
  if (index < 0) return;
  if (command.kind === 'ROLLBACK_TO') {
    setDml(savepoints[index]!.businessDml);
    savepoints.splice(index + 1);
  } else {
    savepoints.splice(index);
  }
}

function tokenizeSql(sql: string): string[][] {
  const statements: string[][] = [];
  let tokens: string[] = [];
  let index = 0;
  const pushStatement = (): void => {
    if (tokens.length > 0) statements.push(tokens);
    tokens = [];
  };
  while (index < sql.length) {
    const character = sql[index]!;
    if (/\s/.test(character)) { index++; continue; }
    if (character === '-' && sql[index + 1] === '-') {
      index += 2;
      while (index < sql.length && sql[index] !== '\n') index++;
      continue;
    }
    if (character === '/' && sql[index + 1] === '*') {
      index += 2;
      let depth = 1;
      while (index < sql.length && depth > 0) {
        if (sql[index] === '/' && sql[index + 1] === '*') { depth++; index += 2; }
        else if (sql[index] === '*' && sql[index + 1] === '/') { depth--; index += 2; }
        else index++;
      }
      continue;
    }
    if (character === '\'') {
      const escapeString = index > 0 && /[eE]/.test(sql[index - 1]!)
        && (index < 2 || !/[a-zA-Z0-9_$]/.test(sql[index - 2]!));
      index++;
      let value = '';
      while (index < sql.length) {
        if (escapeString && sql[index] === '\\') { value += sql[index + 1] ?? ''; index += 2; continue; }
        if (sql[index] === '\'' && sql[index + 1] === '\'') { value += '\''; index += 2; continue; }
        if (sql[index] === '\'') { index++; break; }
        value += sql[index]!;
        index++;
      }
      tokens.push(`string:${value}`);
      continue;
    }
    if (character === '"') {
      index++;
      let value = '';
      while (index < sql.length) {
        if (sql[index] === '"' && sql[index + 1] === '"') { value += '"'; index += 2; continue; }
        if (sql[index] === '"') { index++; break; }
        value += sql[index]!;
        index++;
      }
      tokens.push(`identifier:${value}`);
      continue;
    }
    if (character === '$') {
      const delimiter = /^\$(?:[a-zA-Z_][a-zA-Z0-9_]*)?\$/.exec(sql.slice(index))?.[0];
      if (delimiter) {
        const end = sql.indexOf(delimiter, index + delimiter.length);
        if (end >= 0) { index = end + delimiter.length; tokens.push('string:dollar'); continue; }
      }
    }
    if (character === ';') { pushStatement(); index++; continue; }
    if (/[a-zA-Z_]/.test(character)) {
      const start = index++;
      while (index < sql.length && /[a-zA-Z0-9_$]/.test(sql[index]!)) index++;
      tokens.push(sql.slice(start, index).toLowerCase());
      continue;
    }
    tokens.push(character);
    index++;
  }
  pushStatement();
  return statements;
}

function isPool(value: unknown): value is Pool {
  return typeof value === 'object' && value !== null && 'connect' in value && typeof value.connect === 'function';
}

function isCommitOutcomeUnknown(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return true;
  const code = 'code' in error ? error.code : undefined;
  if (typeof code !== 'string') {
    return error instanceof Error && 'syscall' in error && typeof error.syscall === 'string'
      ? ['connect', 'read', 'write', 'send', 'recv', 'end'].includes(error.syscall)
      : true;
  }
  if (['UNKNOWN_EFFECT', 'DATA_CONNECTION_TIMEOUT', '08001', '08003', '08006', '08007', '40003',
    '57P01', '57P02', '57P03', '57P04', 'ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED',
    'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT'].includes(code)) return true;
  // PostgreSQL SQLSTATE errors are explicit server responses, not an ambiguous lost COMMIT reply.
  if (/^[0-9A-Z]{5}$/.test(code)) return false;
  return true;
}

function isPoolClient(value: unknown): value is PoolClient {
  return typeof value === 'object' && value !== null && 'query' in value && typeof value.query === 'function'
    && 'on' in value && typeof value.on === 'function' && 'removeListener' in value && typeof value.removeListener === 'function'
    && 'release' in value && typeof value.release === 'function';
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return typeof value === 'object' && value !== null && 'aborted' in value && typeof value.aborted === 'boolean'
    && 'throwIfAborted' in value && typeof value.throwIfAborted === 'function'
    && 'addEventListener' in value && typeof value.addEventListener === 'function'
    && 'removeEventListener' in value && typeof value.removeEventListener === 'function';
}

function validTimeout(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647);
}

async function connectWithTimeout(pool: Pool, timeoutMs: number | undefined, signal: AbortSignal): Promise<PoolClient> {
  signal.throwIfAborted();
  let canceled = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abortListener!: () => void;
  const cancellation = new Promise<PoolClient>((_resolve, reject) => {
    abortListener = () => {
      canceled = true;
      reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    signal.addEventListener('abort', abortListener, { once: true });
    if (signal.aborted) abortListener();
    if (!canceled && timeoutMs !== undefined) {
      timeout = setTimeout(() => {
        canceled = true;
        reject(new TenantError('DATA_CONNECTION_TIMEOUT'));
      }, timeoutMs);
    }
  });
  try {
    if (canceled) return await cancellation;
    let checkout: Promise<PoolClient>;
    try { checkout = pool.connect(); }
    catch (error) { checkout = Promise.reject(error); }
    const connection = checkout.then(client => {
      if (canceled) {
        client.release(true);
        throw new TenantError('UNKNOWN_EFFECT');
      }
      return client;
    }, error => {
      if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') throw error;
      throw Object.assign(new Error('Database connection acquisition failed'), { cause: error, code: '08006' });
    });
    void connection.catch(() => undefined);
    return await Promise.race([connection, cancellation]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    signal.removeEventListener('abort', abortListener);
  }
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value;
}
