import { tenantApiOpenApi } from './api-contract.js';

/** Deterministic UTF-8 OpenAPI export, suitable for checked-in docs and client generators. */
export function serializeTenantApiOpenApi(): string {
  return `${JSON.stringify(tenantApiOpenApi, null, 2)}\n`;
}

export function getTenantApiOpenApi() {
  return structuredClone(tenantApiOpenApi);
}
