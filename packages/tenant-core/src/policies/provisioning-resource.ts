import { TenantError } from '../model/error.js';
import type { ProvisioningResource, ProvisioningResourceStep } from '../model/provisioning-resource.js';
import type { ProvisioningEvidenceOutcome, ProvisioningProviderOutcome } from '../ports/provisioning-resource.js';

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SENSITIVE_KEY = /(secret|password|token|credential|endpoint|dsn|connection)/i;

export function deriveProvisioningOperationKey(workflowId: string, planVersion: number, step: ProvisioningResourceStep, attempt: number): string {
  if (!isIdentifier(workflowId) || !Number.isSafeInteger(planVersion) || planVersion < 1
    || !['CREATE', 'ADOPT', 'MIGRATE', 'VERIFY'].includes(step)
    || !Number.isSafeInteger(attempt) || attempt < 1 || attempt > 1000) throw new TenantError('INVALID_INPUT');
  return `provision:${workflowId}:p${planVersion}:${step.toLowerCase()}:a${attempt}`;
}

export function normalizeProvisioningOutcome(value: unknown): ProvisioningProviderOutcome {
  try {
    if (!isPlainRecord(value) || !['CONFIRMED', 'FAILED_NO_EFFECT', 'UNKNOWN'].includes(String(value.status))) return { status: 'UNKNOWN' };
    const status = value.status as ProvisioningProviderOutcome['status'];
    if (status !== 'CONFIRMED') return { status, ...(isIdentifier(value.receiptRef) ? { receiptRef: value.receiptRef } : {}) };
    if (value.resourceRef !== undefined && value.resourceRef !== null && !isIdentifier(value.resourceRef)) return { status: 'UNKNOWN' };
    if (value.ownership !== undefined && value.ownership !== null && !['CREATED_BY_JOB', 'ADOPTED_EXTERNAL'].includes(String(value.ownership))) return { status: 'UNKNOWN' };
    if (value.receiptRef !== undefined && value.receiptRef !== null && !isIdentifier(value.receiptRef)) return { status: 'UNKNOWN' };
    if (value.runtimeSecretRef !== undefined && value.runtimeSecretRef !== null && !isIdentifier(value.runtimeSecretRef)) return { status: 'UNKNOWN' };
    const proof = normalizeProvisioningProof(value.proof);
    if (!proof) return { status: 'UNKNOWN' };
    return {
      status,
      ...(value.resourceRef ? { resourceRef: value.resourceRef } : {}),
      ...(value.ownership ? { ownership: value.ownership as NonNullable<ProvisioningProviderOutcome['ownership']> } : {}),
      receiptRef: value.receiptRef ?? null,
      runtimeSecretRef: value.runtimeSecretRef ?? null,
      proof,
    };
  } catch {
    return { status: 'UNKNOWN' };
  }
}

export function normalizeProvisioningEvidenceOutcome(value: unknown): ProvisioningEvidenceOutcome {
  try {
    if (!isPlainRecord(value)) return { status: 'UNKNOWN' };
    const digest = typeof value.evidenceDigest === 'string' && /^[a-f0-9]{64}$/.test(value.evidenceDigest)
      ? value.evidenceDigest : undefined;
    if (value.status === 'UNKNOWN') return { status: 'UNKNOWN', ...(digest ? { evidenceDigest: digest } : {}) };
    if (!digest) return { status: 'UNKNOWN' };
    if (value.status === 'FAILED_NO_EFFECT') return { status: 'FAILED_NO_EFFECT', evidenceDigest: digest };
    if (value.status !== 'CONFIRMED' || !isIdentifier(value.resourceRef)
      || value.ownership !== 'CREATED_BY_JOB' || !isIdentifier(value.runtimeSecretRef)) return { status: 'UNKNOWN', evidenceDigest: digest };
    const proof = normalizeProvisioningProof(value.proof);
    if (!proof) return { status: 'UNKNOWN', evidenceDigest: digest };
    return { status: 'CONFIRMED', resourceRef: value.resourceRef, ownership: 'CREATED_BY_JOB',
      runtimeSecretRef: value.runtimeSecretRef, evidenceDigest: digest, proof };
  } catch { return { status: 'UNKNOWN' }; }
}

export function transitionProvisioningResource(
  current: ProvisioningResource,
  change: Pick<ProvisioningResource, 'status' | 'outcome' | 'resourceRef' | 'ownership' | 'receiptRef' | 'runtimeSecretRef' | 'proof'>,
  updatedAt: string,
): ProvisioningResource {
  if (!current || !Number.isSafeInteger(current.version) || current.version < 1 || current.version >= Number.MAX_SAFE_INTEGER
    || !isCanonicalTimestamp(current.updatedAt) || !isCanonicalTimestamp(updatedAt) || updatedAt < current.updatedAt) {
    throw new TenantError('INVALID_INPUT');
  }
  const normalized = normalizeResourceChange(current.step, current.status, change);
  return Object.freeze({ ...current, ...normalized, version: current.version + 1, updatedAt });
}

export function isSafeProvisioningIdentifier(value: unknown): value is string { return isIdentifier(value); }

export function normalizeProvisioningProof(value: unknown): Readonly<Record<string, string | number | boolean | null>> | null {
  try {
    if (value === undefined) return Object.freeze({});
    if (!isPlainRecord(value)) return null;
    const keys = Reflect.ownKeys(value);
    if (keys.length > 32) return null;
    const proof: Record<string, string | number | boolean | null> = {};
    for (const key of keys) {
      if (typeof key !== 'string' || !isIdentifier(key) || SENSITIVE_KEY.test(key)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
      const item: unknown = descriptor.value;
      if (item !== null && typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') return null;
      if (typeof item === 'string' && item.length > 200) return null;
      if (typeof item === 'number' && !Number.isFinite(item)) return null;
      proof[key] = item as string | number | boolean | null;
    }
    return Object.freeze(proof);
  } catch { return null; }
}

function normalizeResourceChange(step: ProvisioningResourceStep, currentStatus: ProvisioningResource['status'], value: unknown): Pick<ProvisioningResource, 'status' | 'outcome' | 'resourceRef' | 'ownership' | 'receiptRef' | 'runtimeSecretRef' | 'proof'> {
  const keys = ['status', 'outcome', 'resourceRef', 'ownership', 'receiptRef', 'runtimeSecretRef', 'proof'];
  try {
    if (!isPlainRecord(value)) throw new Error();
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== 'string' || !keys.includes(key))) throw new Error();
    const fields: Record<string, unknown> = {};
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) throw new Error();
      fields[key] = descriptor.value;
    }
    const allowedCurrent: Record<ProvisioningResourceStep, readonly string[]> = {
      CREATE: ['PENDING', 'CREATE_UNKNOWN', 'UNKNOWN'], ADOPT: ['PENDING', 'UNKNOWN'],
      MIGRATE: ['MIGRATING', 'UNKNOWN'], VERIFY: ['VERIFYING', 'UNKNOWN'],
    };
    const allowedTarget: Record<ProvisioningResourceStep, readonly string[]> = {
      CREATE: ['RESOURCE_CONFIRMED', 'CREATE_UNKNOWN', 'FAILED'], ADOPT: ['ADOPTED_EXTERNAL', 'UNKNOWN', 'FAILED'],
      MIGRATE: ['MIGRATED', 'UNKNOWN', 'FAILED'], VERIFY: ['VERIFIED', 'UNKNOWN', 'FAILED'],
    };
    const status = fields.status;
    const outcome = fields.outcome;
    if (!allowedCurrent[step]?.includes(currentStatus) || !allowedTarget[step]?.includes(String(status))) throw new Error();
    const expectedOutcome = status === 'FAILED' ? 'FAILED_NO_EFFECT'
      : status === 'UNKNOWN' || status === 'CREATE_UNKNOWN' ? 'UNKNOWN' : 'CONFIRMED';
    if (outcome !== expectedOutcome) throw new Error();
    for (const key of ['resourceRef', 'receiptRef', 'runtimeSecretRef'] as const) {
      const item = fields[key];
      if (item !== null && !isIdentifier(item)) throw new Error();
    }
    const ownership = fields.ownership;
    if (ownership !== null && ownership !== 'CREATED_BY_JOB' && ownership !== 'ADOPTED_EXTERNAL') throw new Error();
    if ((status === 'RESOURCE_CONFIRMED' && (fields.resourceRef === null || ownership !== 'CREATED_BY_JOB' || fields.runtimeSecretRef === null))
      || (status === 'ADOPTED_EXTERNAL' && (fields.resourceRef === null || ownership !== 'ADOPTED_EXTERNAL' || fields.runtimeSecretRef === null))
      || ((status === 'MIGRATED' || status === 'VERIFIED') && (fields.resourceRef === null || ownership === null))) throw new Error();
    const proof = normalizeProvisioningProof(fields.proof);
    if (proof === null) throw new Error();
    return { status: status as ProvisioningResource['status'], outcome: outcome as ProvisioningResource['outcome'],
      resourceRef: fields.resourceRef as string | null, ownership: ownership as ProvisioningResource['ownership'],
      receiptRef: fields.receiptRef as string | null, runtimeSecretRef: fields.runtimeSecretRef as string | null, proof };
  } catch { throw new TenantError('INVALID_INPUT'); }
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return false;
  try { return new Date(value).toISOString() === value; } catch { return false; }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isIdentifier(value: unknown): value is string { return typeof value === 'string' && IDENTIFIER.test(value); }
