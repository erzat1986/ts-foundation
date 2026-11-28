export interface TenantSwitchState {
  current: { readonly tenantId: string; readonly promise: Promise<boolean> } | null;
}

/** 首次异步查找前同步预留；同目标复用请求，不同目标直接冲突。 */
export function runTenantSwitch(
  state: TenantSwitchState,
  tenantId: string,
  operation: () => Promise<boolean>,
): Promise<boolean> {
  const current = state.current;
  if (current) {
    if (current.tenantId === tenantId) return current.promise;
    return Promise.reject(new Error('TENANT_SWITCH_IN_PROGRESS'));
  }

  const promise = Promise.resolve().then(operation).finally(() => {
    if (state.current?.promise === promise) state.current = null;
  });
  state.current = { tenantId, promise };
  return promise;
}
