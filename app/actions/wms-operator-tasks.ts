'use server'

import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { freshAuthFailureResult, requireFreshPermission, requirePermission } from '@/lib/auth/server'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'
import { completeWmsOperatorTask } from '@/lib/domain/wms/operator-task-done'
import { OWED_REST_TASK } from '@/lib/domain/returns/owed-rest-task'
import { WMS_OPERATOR_TASK_REASON_LABELS, type WmsOperatorTaskPayload, type WmsOperatorTaskReasonValue } from '@/lib/domain/wms/operator-tasks'
import { REFUND_DELETE_TASK_REASONS } from '@/lib/domain/sales/refund-delete-task-reasons'

/**
 * SYNC > EXCEPTIONS: RAISE A WAREHOUSE QUERY.
 *
 * IMS writes no comment to the warehouse (its staff do not read them; only a query raised in their own system reaches them, and the API cannot
 * raise one). Each open task here is a query a person raises by hand from the copy-ready text, then marks Done. Done needs the sync permission and
 * a fresh sign-in, and records who and when. The tasks hold no personal data: order numbers, SKUs and quantities.
 */

/** Tasks per page of the section. */
const OPERATOR_TASK_PAGE_SIZE = 50

export type WmsOperatorTaskRow = {
  id: string
  orderId: string
  /** The IMS order number. */
  orderNumber: string
  connector: string
  /** The warehouse's own order number when recorded, else its id. */
  warehouseOrder: string
  reason: string
  reasonLabel: string
  queryText: string
  createdAt: string
}
export type WmsOperatorTaskPage = { rows: WmsOperatorTaskRow[]; total: number; page: number; pageSize: number }

/** The open tasks, oldest first. The filter is in the database and the page is cut after it, so every open task is reachable by paging. */
export async function listWmsOperatorTasks(pageInput = 0): Promise<WmsOperatorTaskPage> {
  await requirePermission('sync')
  const page = Number.isInteger(pageInput) && pageInput > 0 ? pageInput : 0
  // A shop refund task is not a warehouse query: it has its own section (app/actions/shop-refund-tasks.ts). Nor are the refund delete's own tasks
  // (#1132 R2-LOW-6): they are about Xero and IMS, and have their own section (listRefundDeleteTasks).
  // A scanned return to check is an IMS matter too, not a warehouse query (listScannedReturnTasks).
  const where = { status: 'OPEN' as const, reason: { notIn: ['SHOP_REFUND_DUE' as const, 'SCANNED_RETURN_EXTRA' as const, ...REFUND_DELETE_TASK_REASONS] } }
  const [total, tasks] = await Promise.all([
    db.wmsOperatorTask.count({ where }),
    db.wmsOperatorTask.findMany({
      where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip: page * OPERATOR_TASK_PAGE_SIZE, take: OPERATOR_TASK_PAGE_SIZE,
      select: { id: true, orderId: true, connector: true, externalOrderId: true, reason: true, queryText: true, payload: true, createdAt: true, order: { select: { orderNumber: true } } },
    }),
  ])
  const rows = tasks.map((task): WmsOperatorTaskRow => {
    const payload = (task.payload && typeof task.payload === 'object' && !Array.isArray(task.payload) ? task.payload : {}) as WmsOperatorTaskPayload
    return {
      id: task.id,
      orderId: task.orderId,
      orderNumber: task.order.orderNumber ?? task.orderId,
      connector: task.connector,
      warehouseOrder: payload.externalOrderNumber && payload.externalOrderNumber !== '' ? payload.externalOrderNumber : task.externalOrderId,
      reason: task.reason,
      reasonLabel: payload.kind === OWED_REST_TASK.kind ? 'Cancelled order with a return case refund still to be made' : WMS_OPERATOR_TASK_REASON_LABELS[task.reason],
      queryText: task.queryText,
      createdAt: task.createdAt.toISOString(),
    }
  })
  return { rows, total, page, pageSize: OPERATOR_TASK_PAGE_SIZE }
}

export type RefundDeleteTaskRow = { id: string; orderId: string; orderNumber: string; reason: string; reasonLabel: string; queryText: string; createdAt: string }
export type RefundDeleteTaskPage = { rows: RefundDeleteTaskRow[]; total: number; page: number; pageSize: number }

/**
 * #1132 R2-LOW-6: THE REFUND DELETE'S OWN TASKS (a credit note voided in Xero while the IMS refund stands; a void entry that gave up), oldest first.
 * Not warehouse queries: Done records who and when and changes nothing in Xero, the warehouse or the refund.
 */
export async function listRefundDeleteTasks(pageInput = 0): Promise<RefundDeleteTaskPage> {
  return listImsTasks(REFUND_DELETE_TASK_REASONS, pageInput)
}

async function listImsTasks(reasons: readonly WmsOperatorTaskReasonValue[], pageInput: number): Promise<RefundDeleteTaskPage> {
  await requirePermission('sync')
  const page = Number.isInteger(pageInput) && pageInput > 0 ? pageInput : 0
  const where = { status: 'OPEN' as const, reason: { in: [...reasons] } }
  const [total, tasks] = await Promise.all([
    db.wmsOperatorTask.count({ where }),
    db.wmsOperatorTask.findMany({
      where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip: page * OPERATOR_TASK_PAGE_SIZE, take: OPERATOR_TASK_PAGE_SIZE,
      select: { id: true, orderId: true, reason: true, queryText: true, createdAt: true, order: { select: { orderNumber: true } } },
    }),
  ])
  return {
    rows: tasks.map((task) => ({
      id: task.id, orderId: task.orderId, orderNumber: task.order.orderNumber ?? task.orderId, reason: task.reason,
      reasonLabel: WMS_OPERATOR_TASK_REASON_LABELS[task.reason], queryText: task.queryText, createdAt: task.createdAt.toISOString(),
    })),
    total, page, pageSize: OPERATOR_TASK_PAGE_SIZE,
  }
}

/** Scanned returns with units the order does not account for, oldest first. Done records who and when and changes no stock. */
export async function listScannedReturnTasks(pageInput = 0): Promise<RefundDeleteTaskPage> {
  return listImsTasks(['SCANNED_RETURN_EXTRA'], pageInput)
}

export type MarkWmsOperatorTaskDoneResult = { success: boolean; error?: string; notice?: string } | FreshAuthFailureResult

/**
 * Mark one task done: the query was raised in the warehouse's system. A partial-removal check is refused unless every recorded line is gone from
 * the warehouse order (one read-only look), and then closes the link in the same transaction.
 */
export async function markWmsOperatorTaskDoneAction(taskId: string): Promise<MarkWmsOperatorTaskDoneResult> {
  try {
    const session = await requireFreshPermission('sync')
    if (typeof taskId !== 'string' || taskId === '') return { success: false, error: 'No task was named.' }
    const outcome = await completeWmsOperatorTask({ taskId, userId: session.user.id })
    revalidatePath('/sync/exceptions')
    return outcome.ok ? { success: true, notice: outcome.notice } : { success: false, error: outcome.error }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}
