'use server'

import { requirePermission } from '@/lib/auth/server'
import type { CopyResult } from '@/lib/domain/product-master/copy/types'
import { reorderMedia } from '@/lib/domain/product-master/media/store'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'

/** Uploading is a route (app/api/product-media): a server action's body is too small for a picture. */
export async function reorderProductMedia(productId: string, orderedIds: string[], expectedVersion: number): Promise<CopyResult<void>> {
  const session = await requirePermission('inventory.edit')
  if (!(await isProductEditorEnabled())) return { ok: false, code: 'not_found', message: 'Not found.' }
  return reorderMedia(String(productId), Array.isArray(orderedIds) ? orderedIds.map(String) : [], Number(expectedVersion), session.user.id)
}
