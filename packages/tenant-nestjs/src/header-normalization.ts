import { TenantError } from '@ts-foundation/tenant-core';
import type { TenantNestRequest } from './types.js';

/** Convert adapter header values without losing repeated security-sensitive fields. */
export function normalizeNestHeaders(input: Readonly<Record<string, unknown>>, rawHeaders?: readonly string[]): Record<string, string | undefined> {
  if (rawHeaders !== undefined) {
    if (rawHeaders.length % 2 !== 0) throw new TenantError('INVALID_INPUT');
    const seen = new Set<string>();
    for (let index = 0; index < rawHeaders.length; index += 2) {
      const name = rawHeaders[index];
      if (typeof name !== 'string' || seen.has(name.toLowerCase())) throw new TenantError('INVALID_INPUT');
      seen.add(name.toLowerCase());
    }
  }
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (typeof value === 'string') {
      headers[name] = value;
      continue;
    }
    if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') {
      headers[name] = value[0];
      continue;
    }
    throw new TenantError('INVALID_INPUT');
  }
  return headers;
}

/** Preserve the host request object while exposing only validated, unambiguous headers. */
export function withNormalizedNestHeaders(request: TenantNestRequest): TenantNestRequest {
  const headers = normalizeNestHeaders(request.headers, request.rawHeaders);
  return new Proxy(request, { get(target, property, receiver) {
    return property === 'headers' ? headers : Reflect.get(target, property, receiver);
  } });
}
