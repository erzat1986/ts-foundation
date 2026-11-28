export type IsolationMigrationState =
  | 'REQUESTED' | 'WRITE_FROZEN' | 'COPYING' | 'VERIFYING' | 'ALL_FROZEN'
  | 'SWITCHED' | 'VERIFYING_TARGET' | 'UNFREEZING' | 'COMPLETE'
  | 'ROLLBACK_COPYING' | 'ROLLBACK_VERIFYING' | 'ROLLBACK_RESTORING'
  | 'ROLLED_BACK' | 'BLOCKED_AUTH' | 'UNKNOWN' | 'FAILED';

export interface IsolationMigrationRouteSnapshot {
  readonly bindingId: string;
  readonly routeId: string;
  readonly tenantId: string;
  readonly moduleId: string;
  readonly alias: string;
  readonly sourceId: string;
  readonly targetSourceId: string;
  readonly bindingVersion: number;
  readonly version: number;
}

export interface IsolationMigrationInput {
  readonly id: string;
  readonly tenantId: string;
  readonly routeSnapshots: readonly IsolationMigrationRouteSnapshot[];
  readonly datasetIds: readonly string[];
  readonly createdAt: string;
  /** API发起迁移时固定的目标模式及其tenant版本；历史内部调用可省略。 */
  readonly sourceIsolationMode?: 'SHARED' | 'DEDICATED';
  readonly targetIsolationMode?: 'SHARED' | 'DEDICATED';
  readonly expectedTenantVersion?: number;
}

type IsolationMigrationActiveState = Exclude<IsolationMigrationState,
  'COMPLETE' | 'ROLLED_BACK' | 'BLOCKED_AUTH' | 'UNKNOWN' | 'FAILED'>;
type IsolationMigrationCursorState = 'COPYING' | 'VERIFYING' | 'ROLLBACK_COPYING' | 'ROLLBACK_VERIFYING';
type IsolationMigrationRecoveryState = 'BLOCKED_AUTH' | 'UNKNOWN' | 'FAILED';
type IsolationMigrationPhaseSnapshot<State extends IsolationMigrationActiveState> = State extends IsolationMigrationCursorState
  ? { readonly state: State; readonly cursor: number; readonly resumeState: null }
  : { readonly state: State; readonly cursor: 0; readonly resumeState: null };
type IsolationMigrationRecoverySnapshot = {
  [State in IsolationMigrationActiveState]: State extends IsolationMigrationCursorState
    ? { readonly state: IsolationMigrationRecoveryState; readonly cursor: number; readonly resumeState: State }
    : { readonly state: IsolationMigrationRecoveryState; readonly cursor: 0; readonly resumeState: State }
}[IsolationMigrationActiveState];

export type IsolationMigration = IsolationMigrationInput & { readonly version: number; readonly updatedAt: string } & (
  { [State in IsolationMigrationActiveState]: IsolationMigrationPhaseSnapshot<State> }[IsolationMigrationActiveState]
  | { readonly state: 'COMPLETE' | 'ROLLED_BACK'; readonly cursor: 0; readonly resumeState: null }
  | IsolationMigrationRecoverySnapshot
);

export type IsolationMigrationEvent =
  | 'WRITE_FROZEN' | 'COPY_STARTED' | 'DATASET_COPIED' | 'DATASET_VERIFIED'
  | 'ROUTES_SWITCHED' | 'TARGET_VERIFY_STARTED' | 'TARGET_VERIFIED' | 'UNFROZEN'
  | 'AUTHORIZATION_LOST' | 'AUTHORIZATION_RESTORED' | 'OUTCOME_UNKNOWN'
  | 'OPERATION_FAILED' | 'VERIFICATION_FAILED' | 'ROLLBACK_REQUESTED'
  | 'FAILURE_RETRY_REQUESTED'
  | 'ROLLBACK_DATASET_COPIED' | 'ROLLBACK_DATASET_VERIFIED' | 'ROLLBACK_ROUTES_RESTORED';

export type IsolationMigrationStep =
  | 'FREEZE_WRITES' | 'START_COPY' | 'COPY_DATASET' | 'VERIFY_DATASET'
  | 'SWITCH_ROUTES' | 'START_TARGET_VERIFY' | 'VERIFY_TARGET' | 'UNFREEZE'
  | 'ROLLBACK_COPY_DATASET' | 'ROLLBACK_VERIFY_DATASET' | 'RESTORE_ROUTES';

export type IsolationMigrationRunResult =
  | { readonly status: 'STEP_COMPLETED'; readonly step: IsolationMigrationStep }
  | { readonly status: 'UNKNOWN'; readonly step: IsolationMigrationStep }
  | { readonly status: 'FAILED'; readonly step: IsolationMigrationStep }
  | { readonly status: 'BLOCKED_AUTH' }
  | { readonly status: 'COMPLETE' };
