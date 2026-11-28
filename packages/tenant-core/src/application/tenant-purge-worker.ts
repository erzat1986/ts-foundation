import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { TenantContext } from '../model/identity.js';
import type { TenantPurgeDataTarget, TenantPurgeLease, TenantPurgeProviderResult, TenantPurgeSecretTarget, TenantPurgeWorkflow } from '../model/tenant-lifecycle.js';
import type { TenantPurgeEffectProvider, TenantPurgeExecutionRepository, TenantPurgeProviders, TenantPurgeWorker } from '../ports/tenant-lifecycle.js';

export interface TenantPurgeWorkerOptions {
  readonly repository: TenantPurgeExecutionRepository;
  readonly providers: TenantPurgeProviders;
}

/** 一次调用最多执行一个外部清理步骤；UNKNOWN只查询稳定operationKey，不盲目重发。 */
export class TenantPurgeWorkflowWorker implements TenantPurgeWorker {
  constructor(private readonly options: TenantPurgeWorkerOptions) {
    validateProviderId(options.providers.dataProviderId);
    validateProviderId(options.providers.secretProviderId);
  }

  async runOneStep(actor: TenantContext, lease: TenantPurgeLease): Promise<'STEP_COMPLETED' | 'UNKNOWN' | 'FAILED' | 'COMPLETE'> {
    actor = snapshotActorContext(actor);
    const workflow = await this.options.repository.loadForExecution(actor, lease);
    if (workflow.state === 'COMPLETE') return 'COMPLETE';
    if (workflow.state !== 'RUNNING') throw new TenantError('CONFLICT');
    const dataTarget = workflow.step === 'DATA_CLEANUP'
      ? await this.options.repository.getDataCleanupTarget(actor, lease)
      : null;
    const secretTarget = workflow.step === 'SECRET_CLEANUP'
      ? await this.options.repository.getSecretCleanupTarget(actor, lease)
      : null;
    const action = resolveStep(workflow, this.options.providers, dataTarget, secretTarget);
    if (action.kind === 'ADVANCE') {
      await this.options.repository.advanceStep(actor, lease, workflow.version, workflow.step, action.nextStep, action.nextCursor);
      return action.nextStep === 'COMPLETE' ? 'COMPLETE' : 'STEP_COMPLETED';
    }

    const existing = await this.options.repository.getReceipt(actor, lease, action.stepKey);
    const operationKey = existing?.operationKey ?? `tenant-purge:${workflow.id}:${action.stepKey}`;
    if (operationKey.length > 240) throw new TenantError('INVALID_INPUT');
    if (existing && (existing.workflowId !== workflow.id || existing.stepKey !== action.stepKey || existing.providerId !== action.providerId)) {
      throw new TenantError('CONFLICT');
    }
    const receipt = existing ?? {
      workflowId: workflow.id, stepKey: action.stepKey, operationKey, providerId: action.providerId,
      status: 'PENDING' as const, receiptReference: null, version: 1,
    };
    if (existing?.status === 'FAILED_NO_EFFECT' || existing?.status === 'CONFIRMED') throw new TenantError('CONFLICT');
    const dispatchWorkflow = await this.options.repository.loadForExecution(actor,lease);
    if (dispatchWorkflow.version !== workflow.version || dispatchWorkflow.step !== workflow.step || dispatchWorkflow.cursor !== workflow.cursor) {
      throw new TenantError('VERSION_CONFLICT');
    }
    let result: TenantPurgeProviderResult;
    let receiptVersion = receipt.version;
    if (existing && existing.status !== 'PENDING') {
      try {
        result = await lookupProvider(actor, dispatchWorkflow, action, operationKey, lease);
      } catch {
        await this.options.repository.markEffect(actor, lease, workflow.version, receiptVersion, 'UNKNOWN');
        return 'UNKNOWN';
      }
      if (result.status === 'NOT_FOUND') {
        await this.options.repository.markEffect(actor, lease, workflow.version, receiptVersion, 'UNKNOWN');
        return 'UNKNOWN';
      }
    } else {
      if (!existing) await this.options.repository.createReceipt(actor, lease, receipt);
      const dispatching = await this.options.repository.beginEffect(actor, lease, action.stepKey, workflow.version, receipt.version);
      receiptVersion = dispatching.version;
      try {
        result = await executeProvider(actor, dispatchWorkflow, action, operationKey, lease);
      } catch {
        await this.options.repository.markEffect(actor, lease, workflow.version, receiptVersion, 'UNKNOWN');
        return 'UNKNOWN';
      }
    }
    if (!result || !['CONFIRMED','FAILED_NO_EFFECT','UNKNOWN'].includes(result.status)) throw new TenantError('INVALID_INPUT');

    if (result.status === 'CONFIRMED') {
      if (!isSafeReceipt(result.receiptReference)) throw new TenantError('INVALID_INPUT');
      const { nextStep, nextCursor } = nextAfter(workflow);
      await this.options.repository.confirmAndAdvance(actor, lease, action.stepKey, workflow.version, receiptVersion,
        result.receiptReference, nextStep, nextCursor);
      return nextStep === 'COMPLETE' ? 'COMPLETE' : 'STEP_COMPLETED';
    }
    if (result.status === 'UNKNOWN') {
      await this.options.repository.markEffect(actor, lease, workflow.version, receiptVersion, 'UNKNOWN');
      return 'UNKNOWN';
    }
    await this.options.repository.markEffect(actor, lease, workflow.version, receiptVersion, 'FAILED_NO_EFFECT');
    return 'FAILED';
  }
}

type StepAction =
  | { readonly kind: 'ADVANCE'; readonly nextStep: TenantPurgeWorkflow['step']; readonly nextCursor: number }
  | { readonly kind: 'EFFECT'; readonly stepKey: string; readonly providerId: string;
      readonly provider: TenantPurgeEffectProvider | TenantPurgeProviders['dataCleanup'] | TenantPurgeProviders['secretCleanup'];
      readonly dataTarget?: TenantPurgeDataTarget; readonly secretTarget?: TenantPurgeSecretTarget };

function resolveStep(workflow: TenantPurgeWorkflow, providers: TenantPurgeProviders, dataTarget: TenantPurgeDataTarget | null,
  secretTarget: TenantPurgeSecretTarget | null): StepAction {
  if (workflow.step === 'MODULE_HOOKS') {
    const hook = workflow.moduleHooks[workflow.cursor];
    if (hook) return { kind: 'EFFECT', stepKey: `hook:${hook.id}`, providerId: hook.providerId, provider: providers.moduleHooks };
    return { kind: 'ADVANCE', nextStep: 'DATA_CLEANUP', nextCursor: 0 };
  }
  if (workflow.step === 'DATA_CLEANUP') {
    if (!dataTarget) throw new TenantError('CONFLICT');
    return { kind: 'EFFECT', stepKey: 'data:tenant-scope', providerId: providers.dataProviderId,
      provider: providers.dataCleanup, dataTarget };
  }
  if (workflow.step === 'SECRET_CLEANUP') {
    if (!secretTarget) throw new TenantError('CONFLICT');
    return { kind: 'EFFECT', stepKey: 'secret:tenant-references', providerId: providers.secretProviderId,
      provider: providers.secretCleanup, secretTarget };
  }
  if (workflow.step === 'TOMBSTONE') return { kind: 'ADVANCE', nextStep: 'COMPLETE', nextCursor: 0 };
  if (workflow.step === 'COMPLETE') return { kind: 'ADVANCE', nextStep: 'COMPLETE', nextCursor: 0 };
  throw new TenantError('CONFLICT');
}

function lookupProvider(actor: TenantContext, workflow: TenantPurgeWorkflow,
  provider: StepAction & { readonly kind: 'EFFECT' }, operationKey: string, lease: TenantPurgeLease): Promise<TenantPurgeProviderResult> {
  if (provider.dataTarget) {
    return (provider.provider as TenantPurgeProviders['dataCleanup']).lookup(actor,workflow,provider.dataTarget,
      provider.stepKey,operationKey,provider.providerId,lease);
  }
  if (provider.secretTarget) {
    return (provider.provider as TenantPurgeProviders['secretCleanup']).lookup(actor, workflow,
      provider.stepKey, operationKey, provider.providerId, lease, provider.secretTarget);
  }
  return (provider.provider as TenantPurgeEffectProvider).lookup(actor,workflow,provider.stepKey,
    operationKey,provider.providerId,lease);
}

function executeProvider(actor: TenantContext, workflow: TenantPurgeWorkflow,
  provider: StepAction & { readonly kind: 'EFFECT' }, operationKey: string, lease: TenantPurgeLease): Promise<Exclude<TenantPurgeProviderResult, { readonly status: 'NOT_FOUND' }>> {
  if (provider.dataTarget) {
    return (provider.provider as TenantPurgeProviders['dataCleanup']).execute(actor,workflow,provider.dataTarget,
      provider.stepKey,operationKey,provider.providerId,lease);
  }
  if (provider.secretTarget) {
    return (provider.provider as TenantPurgeProviders['secretCleanup']).execute(actor, workflow,
      provider.stepKey, operationKey, provider.providerId, lease, provider.secretTarget);
  }
  return (provider.provider as TenantPurgeEffectProvider).execute(actor,workflow,provider.stepKey,
    operationKey,provider.providerId,lease);
}

function nextAfter(workflow: TenantPurgeWorkflow): { readonly nextStep: TenantPurgeWorkflow['step']; readonly nextCursor: number } {
  if (workflow.step === 'MODULE_HOOKS') {
    const nextCursor = workflow.cursor + 1;
    return nextCursor < workflow.moduleHooks.length ? { nextStep: 'MODULE_HOOKS', nextCursor }
      : { nextStep: 'DATA_CLEANUP', nextCursor: 0 };
  }
  if (workflow.step === 'DATA_CLEANUP') return { nextStep: 'SECRET_CLEANUP', nextCursor: 0 };
  if (workflow.step === 'SECRET_CLEANUP') return { nextStep: 'TOMBSTONE', nextCursor: 0 };
  throw new TenantError('CONFLICT');
}

function validateProviderId(value: string): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value)) throw new TenantError('INVALID_INPUT');
}

function isSafeReceipt(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value;
}
