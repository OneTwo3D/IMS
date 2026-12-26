import type { Prisma } from '@/app/generated/prisma/client'
import { canReduceStock } from '@/lib/domain/inventory/adjustment-reason-direction'

/** The stock adjustment reason whose account takes the value of billed units that were closed as never arriving and written off. */
export const PO_SHORT_WRITE_OFF_REASON_KEY = 'po_short_write_off_reason_id'

export const PO_SHORT_WRITE_OFF_NOT_SET = 'No write-off reason is set for missing purchase order units, so they cannot be written off.'

export const PO_SHORT_WRITE_OFF_IS_TRANSIT =
  "The write-off reason's GL account is the Stock in Transit account, so writing off to it would move nothing. Choose a reason with a different account."

export type PoShortWriteOffReason = { ok: true; reasonId: string; accountCode: string } | { ok: false; message: string }

/** Whether this adjustment reason can take a write-off: it exists, is active, may remove stock and has a GL account. */
export async function validatePoShortWriteOffReason(
  client: Pick<Prisma.TransactionClient, 'adjustmentReason'>,
  reasonId: string,
  /** The connected accounting system's Stock in Transit account, where the caller knows it. */
  transitAccount?: string | null,
): Promise<PoShortWriteOffReason> {
  const reason = await client.adjustmentReason.findUnique({ where: { id: reasonId }, select: { name: true, active: true, direction: true, accountCode: true } })
  if (!reason) return { ok: false, message: 'The write-off reason set for missing purchase order units does not exist.' }
  if (!reason.active) return { ok: false, message: `The write-off reason "${reason.name}" is inactive.` }
  if (!canReduceStock(reason.direction)) return { ok: false, message: `The write-off reason "${reason.name}" only adds stock. Choose one that may reduce stock.` }
  const accountCode = reason.accountCode?.trim()
  if (!accountCode) return { ok: false, message: `The write-off reason "${reason.name}" has no GL account.` }
  if (transitAccount?.trim() === accountCode) return { ok: false, message: PO_SHORT_WRITE_OFF_IS_TRANSIT }
  return { ok: true, reasonId, accountCode }
}

export async function readPoShortWriteOffReason(
  client: Pick<Prisma.TransactionClient, 'setting' | 'adjustmentReason'>,
  transitAccount?: string | null,
): Promise<PoShortWriteOffReason> {
  const setting = await client.setting.findUnique({ where: { key: PO_SHORT_WRITE_OFF_REASON_KEY }, select: { value: true } })
  if (!setting?.value) return { ok: false, message: PO_SHORT_WRITE_OFF_NOT_SET }
  return validatePoShortWriteOffReason(client, setting.value, transitAccount)
}
