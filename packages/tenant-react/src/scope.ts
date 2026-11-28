import { createContext, useContext } from 'react';
import type { TenantApiClient } from '@ts-foundation/tenant-contracts';

export interface TenantAdminSession {
  readonly displayName?: string;
  readonly currentTenantId: string;
}

/** 登录、切租户与秘密选择完全由宿主提供；组件不读取或保存凭据。 */
export interface TenantAdminHost {
  getSession(): Promise<TenantAdminSession | null>;
  signIn(returnTo: string): void | Promise<void>;
  signOut(): void | Promise<void>;
  selectTenant(tenantId: string): Promise<void>;
  selectSecretRef?(purpose: 'CONFIG' | 'DATA_SOURCE' | 'THIRD_PARTY_MAPPING'): Promise<string | null>;
}

export interface TenantAdminAppProps {
  readonly client: TenantApiClient;
  readonly host: TenantAdminHost;
  readonly basename?: string;
}

interface TenantScope {
  readonly client: TenantApiClient;
  readonly host: TenantAdminHost;
  readonly session: TenantAdminSession;
  readonly tenants: readonly Record<string, unknown>[];
  readonly searchTenants: (query: string) => Promise<readonly Record<string, unknown>[]>;
  readonly switchTenant: (tenantId: string) => Promise<boolean>;
  readonly registerUnsavedEdit: (editorId: string, dirty: boolean) => void;
  readonly refreshSession: () => Promise<void>;
  readonly scopeGeneration: number;
}

export const TenantScopeContext = createContext<TenantScope | null>(null);

export function useTenantAdminScope(): TenantScope {
  const scope = useContext(TenantScopeContext);
  if (!scope) throw new Error('TenantAdminApp context is required');
  return scope;
}
