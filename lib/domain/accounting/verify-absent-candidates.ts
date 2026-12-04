import { db } from '@/lib/db'
import { listVerifyAbsentCandidates, type VerifyAbsentCandidate } from '@/lib/domain/accounting/verify-absent-service'

/** The rows of one order a "verify absent" could lift, read from the live database (read-only; the order page calls it for Admin and Manager). */
export function getVerifyAbsentCandidates(orderId: string): Promise<VerifyAbsentCandidate[]> {
  return listVerifyAbsentCandidates(db, orderId)
}
