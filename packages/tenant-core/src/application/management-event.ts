import type { Clock, TransactionScope } from '../ports/index.js';
export async function managementEvent(tx: TransactionScope, nextId: () => string, clock: Clock, actorId: string, aggregateId: string, version: number, action: string, requestId?: string): Promise<void> {
  const eventId = nextId(); const occurredAt = clock.now();
  await tx.appendAudit({ eventId, aggregateId, aggregateVersion: version, actorId, action, requestId: requestId ?? eventId, occurredAt });
  await tx.appendOutbox({ eventId, aggregateId, aggregateVersion: version, type: action, payload: { aggregateId }, occurredAt });
}
