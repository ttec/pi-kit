import {
  WorkDeliveryAdvanceSchema,
  WorkDeliveryProjectionSchema,
  WorkDeliveryRecordSchema,
  type DeliveryResult,
  type WorkDeliveryRecord,
} from '@pi-kit/protocol';

/** Projection consumes trusted stored records; parsing alone never establishes receipt provenance. */
export function projectWorkDelivery(input: WorkDeliveryRecord): DeliveryResult {
  const record = WorkDeliveryRecordSchema.parse(input);
  const base = {
    requestId: record.requestId,
    threadRef: record.threadRef,
    deliveryRevision: record.deliveryRevision,
    receipt: 'confirmed' as const,
    receiptAt: record.receiptAt,
    ...('queueAcceptedAt' in record && record.queueAcceptedAt ? { queueAcceptedAt: record.queueAcceptedAt } : {}),
  };
  let delivery: DeliveryResult;
  switch (record.state) {
    case 'received':
      delivery = { ...base, status: 'unknown', reason: 'AWAITING_DISPATCH', retry: 'notNeeded' };
      break;
    case 'queued':
    case 'sdkQueued':
      delivery = { ...base, status: 'queued', queueAcceptedAt: record.queueAcceptedAt, retry: 'notNeeded' };
      break;
    case 'visible':
      delivery = {
        ...base,
        status: 'visible',
        messageId: record.messageId,
        visibleAt: record.visibleAt,
        retry: 'notNeeded',
      };
      break;
    case 'failed':
      delivery = {
        ...base,
        status: 'failed',
        reason: record.reason,
        retry:
          record.reason === 'SUPERSEDED' || record.nonacceptance.state === 'excludedFromSdkQueue'
            ? 'notNeeded'
            : 'sameIdAfterConfirmation',
      };
      break;
    default:
      delivery = { ...base, status: 'unknown', reason: 'ATTEMPT_UNRESOLVED', retry: 'blockedUnknown' };
  }
  return WorkDeliveryProjectionSchema.parse({ record, delivery }).delivery;
}

export function advanceWorkObservation(previous: DeliveryResult, next: DeliveryResult): DeliveryResult {
  return WorkDeliveryAdvanceSchema.parse({ previous, next }).next;
}

/** Called only behind the actual continuity fence, never permission to dispatch by itself. */
export function recoverWorkDelivery(input: WorkDeliveryRecord): WorkDeliveryRecord {
  const record = WorkDeliveryRecordSchema.parse(input);
  if (record.state !== 'dispatching' && record.state !== 'sdkQueued' && record.state !== 'handled') return record;
  return WorkDeliveryRecordSchema.parse({
    requestId: record.requestId,
    threadRef: record.threadRef,
    receiptAt: record.receiptAt,
    ...('queueAcceptedAt' in record && record.queueAcceptedAt ? { queueAcceptedAt: record.queueAcceptedAt } : {}),
    state: 'unknown',
    attemptId: record.attemptId,
    deliveryRevision: record.deliveryRevision + 1,
    reason: 'ATTEMPT_UNRESOLVED',
  });
}
