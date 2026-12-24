'use server'

import { revalidatePath } from 'next/cache'
import { unstable_rethrow } from 'next/navigation'
import { z } from 'zod'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { requireInternalUser, requirePermission } from '@/lib/auth/server'
import { runPostCommit } from '@/lib/domain/post-commit'

// ---------------------------------------------------------------------------
// Supplier return reasons: a configured list (Settings > Inventory), chosen on the handheld scanner when goods go back to a supplier.
// The same shape as the customer return reasons (return-reasons.ts). A reason that supplier returns point at cannot be deleted
// (deactivate it instead), so their history keeps it.
// ---------------------------------------------------------------------------

import type { ReturnReason, ReturnReasonFormState, ReturnReasonInput } from '@/app/actions/return-reasons'

const SELECT = { id: true, name: true, sortOrder: true, active: true } as const

const reasonSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  sortOrder: z.coerce.number().int().default(0),
  active: z.boolean().default(true),
})

export async function getSupplierReturnReasons(activeOnly = false): Promise<ReturnReason[]> {
  await requireInternalUser()
  return db.supplierReturnReason.findMany({
    where: activeOnly ? { active: true } : undefined,
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: SELECT,
  })
}

/** Another reason already uses this name, ignoring case: a name must identify one reason. */
async function nameTaken(name: string, exceptId?: string): Promise<boolean> {
  const clash = await db.supplierReturnReason.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  })
  return clash !== null
}

export async function createSupplierReturnReason(data: ReturnReasonInput): Promise<ReturnReasonFormState> {
  await requirePermission('settings.company')
  const parsed = reasonSchema.safeParse(data)
  if (!parsed.success) return { errors: parsed.error.flatten().fieldErrors }
  const { name, sortOrder, active } = parsed.data
  try {
    if (await nameTaken(name)) return { errors: { name: ['A supplier return reason with this name already exists'] } }
    const item = await db.supplierReturnReason.create({ data: { name, sortOrder, active }, select: SELECT })
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', entityId: item.id, tag: 'settings', action: 'created', description: `Created supplier return reason: ${name}` })
      revalidatePath('/settings', 'layout')
    }, 'Failed to record the new supplier return reason')
    if (postCommit.status === 'failed') return { success: true, item, warning: postCommit.error }
    return { success: true, item }
  } catch (e) {
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'created', level: 'ERROR', description: `Failed to create supplier return reason: ${name}` })
    return { message: 'Failed to create reason.' }
  }
}

export async function updateSupplierReturnReason(id: string, data: ReturnReasonInput): Promise<ReturnReasonFormState> {
  await requirePermission('settings.company')
  const parsed = reasonSchema.safeParse(data)
  if (!parsed.success) return { errors: parsed.error.flatten().fieldErrors }
  const { name, sortOrder, active } = parsed.data
  try {
    if (await nameTaken(name, id)) return { errors: { name: ['A supplier return reason with this name already exists'] } }
    const item = await db.supplierReturnReason.update({ where: { id }, data: { name, sortOrder, active }, select: SELECT })
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', entityId: item.id, tag: 'settings', action: 'updated', description: `Updated supplier return reason: ${name}` })
      revalidatePath('/settings', 'layout')
    }, 'Failed to record the supplier return reason change')
    if (postCommit.status === 'failed') return { success: true, item, warning: postCommit.error }
    return { success: true, item }
  } catch (e) {
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'updated', level: 'ERROR', description: `Failed to update supplier return reason: ${name}` })
    return { message: 'Failed to update reason.' }
  }
}

export async function deleteSupplierReturnReason(id: string): Promise<{ error?: string; warning?: string }> {
  await requirePermission('settings.company')
  try {
    const inUse = await db.purchaseReturn.count({ where: { reasonId: id } })
    if (inUse > 0) {
      return { error: `This reason is used by ${inUse} supplier return${inUse === 1 ? '' : 's'}. Set it inactive instead, so their history keeps it.` }
    }
    await db.supplierReturnReason.delete({ where: { id } })
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'deleted', description: 'Deleted supplier return reason' })
      revalidatePath('/settings', 'layout')
    }, 'Failed to record the supplier return reason deletion')
    // The row is GONE: reporting an error would invite a retry of a delete that succeeded.
    if (postCommit.status === 'failed') return { warning: postCommit.error }
    return {}
  } catch (e) {
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'deleted', level: 'ERROR', description: 'Failed to delete supplier return reason' })
    return { error: 'Failed to delete reason.' }
  }
}
