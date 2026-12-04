'use server'

import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { freshAuthFailureResult, requireFreshRole } from '@/lib/auth/server'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { lookupDocumentAbsence } from '@/lib/connectors/accounting-absence-lookup'
import { accountingReadRefusal } from '@/lib/domain/accounting/accounting-read-gate'
import { VERIFY_ABSENT_ROLES, type VerifyAbsentRefusalCode } from '@/lib/domain/accounting/verify-absent'
import { verifyAbsentInAccountingSystem } from '@/lib/domain/accounting/verify-absent-service'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'

// ---------------------------------------------------------------------------
// VERIFY ABSENT IN THE ACCOUNTING SYSTEM - the authenticated entry point. The rule is lib/domain/accounting/verify-absent.ts, the flow
// lib/domain/accounting/verify-absent-service.ts; this module is the guard, the wiring and the audit text. A 'use server' module exports async
// functions only, so the result type is spelled in the callers' terms rather than re-exported.
//
// ADMIN or MANAGER only, with a FRESH session (a ledger-affecting statement: it is what lets an order be hard-deleted).
// ---------------------------------------------------------------------------

type VerifyAbsentActionResult =
  | { success: true; message: string }
  | { success: false; error: string; code: VerifyAbsentRefusalCode }
  | FreshAuthFailureResult

export async function verifyAbsentInAccounting(syncLogId: string): Promise<VerifyAbsentActionResult> {
  try {
    const session = await requireFreshRole(...VERIFY_ABSENT_ROLES)
    if (typeof syncLogId !== 'string' || syncLogId.trim() === '') {
      return { success: false, code: 'ROW_MISSING', error: 'No accounting sync row was named.' }
    }
    const actorLabel = session.user.name ?? session.user.email ?? session.user.id
    const result = await verifyAbsentInAccountingSystem(
      { syncLogId, userId: session.user.id ?? null, actorLabel },
      {
        client: db,
        lookup: lookupDocumentAbsence,
        readGate: accountingReadRefusal,
        // THE AUDIT ROW COMMITS WITH THE STAMP: the transactional logger throws on failure, which rolls the stamp back - a proof that lets an order be
        // deleted never exists unaudited.
        audit: (tx, rec, note) => logActivityInTransaction(tx, {
          userId: session.user.id ?? null,
          entityType: 'SALES_ORDER',
          entityId: rec.orderId,
          action: 'accounting_sync_verified_absent',
          tag: 'accounting',
          // WARNING: a row that was unproven is now proven, on a money path; it belongs in the level-filtered accounting views.
          level: 'WARNING',
          description:
            `${actorLabel} verified ${rec.type} sync row ${rec.syncLogId} ABSENT from ${rec.connector} at ${rec.checkedAt.toISOString()}: `
            + `asked read-only for invoice number ${rec.query.documentNumber}, ${rec.connector} (organisation ${rec.tenantId}) answered that no such document exists. `
            + `The row went from ${rec.priorStanding} to PROVEN_NOT_POSTED. ${note}`,
          metadata: {
            syncLogId: rec.syncLogId,
            type: rec.type,
            connector: rec.connector,
            queried: { documentKind: rec.query.documentKind, documentNumber: rec.query.documentNumber },
            answer: 'ABSENT',
            tenantId: rec.tenantId,
            connectionGeneration: rec.connectionGeneration,
            checkedAt: rec.checkedAt.toISOString(),
            checkedBy: session.user.id ?? null,
            priorStanding: rec.priorStanding,
            priorBasis: rec.priorBasis,
            attemptRevision: rec.attemptRevision,
          },
        }),
        auditRefused: async (info) => {
          await logActivity({
            userId: session.user.id ?? null,
            entityType: 'SALES_ORDER',
            entityId: info.orderId,
            action: 'accounting_sync_verify_absent_refused',
            tag: 'accounting',
            level: 'WARNING',
            description:
              `${actorLabel} asked ${info.connector} read-only for invoice number ${info.query.documentNumber} (sync row ${info.syncLogId}) at ${info.checkedAt.toISOString()}; `
              + `the answer did NOT prove it absent. ${info.refusal.error}`,
            metadata: {
              syncLogId: info.syncLogId,
              connector: info.connector,
              queried: { documentKind: info.query.documentKind, documentNumber: info.query.documentNumber },
              answer: info.answer.kind,
              checkedAt: info.checkedAt.toISOString(),
              checkedBy: session.user.id ?? null,
              code: info.refusal.code,
            },
          })
        },
      },
    )
    if (!result.ok) return { success: false, code: result.code, error: result.error }
    revalidatePath(`/sales/${result.record.orderId}`)
    return {
      success: true,
      message: `${result.record.connector} has no document with invoice number ${result.record.query.documentNumber}. This row is now proven not posted, so it no longer blocks deleting the order.`,
    }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}
