import { db } from '@/lib/db'
import { isRequestIdUsedByAnotherKind, type RequestWriteKind } from '@/lib/domain/inventory/request-claim'
import { MobileApiError } from '@/lib/mobile/route'

export function requestIdConflict(): MobileApiError {
  return new MobileApiError(409, 'conflict', 'This requestId was already used for a different request. Nothing was booked.')
}

/**
 * A requestId belongs to one action: one that already booked something of ANOTHER kind is a conflict. (The same kind with
 * other content is each route's own comparison.) Two arriving at once are told apart in the booking transaction itself
 * (lib/domain/inventory/request-claim.ts), and the loser gets this answer too.
 */
export async function assertRequestIdUnusedElsewhere(requestId: string, kind: RequestWriteKind): Promise<void> {
  if (await isRequestIdUsedByAnotherKind(db, requestId, kind)) throw requestIdConflict()
}
