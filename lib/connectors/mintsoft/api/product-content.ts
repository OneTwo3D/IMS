/**
 * MINTSOFT PRODUCT CONTENT: THE WIRE FORMAT AND THE SEND, AND NOTHING ELSE.
 *
 * Product CONTENT (description, picture) is authored in WooCommerce and reaches Mintsoft through
 * IMS. This file knows how Mintsoft is told; WHETHER it is told (the producer disposition, change detection, the
 * never-empty rule) is decided by sync/product-content-sync.ts before anything here runs.
 *
 * It is a `POST /api/Product` carrying the product's ID, its SKU and ONLY the changed content fields, so product
 * meta (name, barcode, weight, customs data) is not in the body and cannot be touched by a content update.
 *
 * CONTRACT STATUS (proven live 2026-12-07, controlled owner-approved test on one stage-tenant product, restored afterwards):
 *   - `Description`: `POST /api/Product {ID, SKU, Description}` answered Success:true and the read-back showed ONLY Description
 *     changed, applied exactly. The wire name and the partial-body semantics (the other fields are left alone) are VERIFIED.
 *   - `ImageURL` is a field IMS has sent in the product upsert for a long time (VERIFIED in use).
 *   - `ShortDescription` is NOT a Mintsoft field. Mintsoft answers Success:true "Product Successfully Updated! Nothing to
 *     update/add" and changes nothing. It is therefore not in the wire map and IMS does not push the hub's short description
 *     anywhere (it is kept in the hub only; folding it into Description would overwrite the long description).
 *
 * SUCCESS IS NOT PROOF. Because Mintsoft answers Success:true for a body it ignored, a content write counts as applied only
 * when Success is true AND a read-back (GET /api/Product/{id}) shows the value IMS sent. A "Nothing to update/add" answer
 * whose read-back does not show the value is not applied.
 */

import type { WmsProductContentResult, WmsProductContentUpdate } from '@/lib/connectors/wms/types'
import { mintsoftRequest } from './client'
import { describeUpstreamBody } from '@/lib/observability/upstream-body'

export type MintsoftContentField = 'description' | 'imageUrl'

export const MINTSOFT_CONTENT_WIRE: Readonly<Record<MintsoftContentField, { wire: string; verified: boolean }>> = {
  // VERIFIED 2026-12-07 by a controlled live write + read-back (see the header). No `shortDescription`: Mintsoft has no such field.
  description: { wire: 'Description', verified: true },
  imageUrl: { wire: 'ImageURL', verified: true },
}

export const MINTSOFT_CONTENT_FIELDS = Object.keys(MINTSOFT_CONTENT_WIRE) as MintsoftContentField[]

export function buildMintsoftProductContentRequest(update: WmsProductContentUpdate): {
  path: string
  method: 'POST'
  body: string
} {
  const sku = update.sku.trim()
  const externalProductId = update.externalProductId.trim()
  if (!sku || !externalProductId) throw new Error('A Mintsoft content update needs the product id and SKU')
  const body: Record<string, unknown> = {
    ID: /^\d+$/.test(externalProductId) ? Number.parseInt(externalProductId, 10) : externalProductId,
    SKU: sku,
  }
  let fields = 0
  for (const field of MINTSOFT_CONTENT_FIELDS) {
    const value = update[field]
    if (value === undefined) continue
    // THE NEVER-EMPTY RULE, at the lowest level: a blank value is refused here, so no caller can send an erasure.
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`Refusing to send an empty ${field} to Mintsoft: content is never erased by an empty value`)
    }
    body[MINTSOFT_CONTENT_WIRE[field].wire] = value
    fields += 1
  }
  if (fields === 0) throw new Error('A Mintsoft content update needs at least one content field')
  return { path: '/api/Product', method: 'POST', body: JSON.stringify(body) }
}

/** Mintsoft ANSWERED the content update and said no (HTTP 2xx, `Success: false`). Distinct from a timeout or a transport error, which say nothing about the value. */
export class MintsoftContentRefusedError extends Error {
  readonly refusedByMintsoft = true
  constructor(message: string) {
    super(message)
    this.name = 'MintsoftContentRefusedError'
  }
}

export function isMintsoftContentRefusal(error: unknown): boolean {
  return error instanceof MintsoftContentRefusedError || (error instanceof Error && error.name === 'MintsoftContentRefusedError')
}

export async function updateMintsoftProductContent(update: WmsProductContentUpdate): Promise<WmsProductContentResult> {
  const request = buildMintsoftProductContentRequest(update)
  const result = await mintsoftRequest<unknown>(request.path, { method: request.method, body: request.body })
  if (result.held) return { sent: false, held: true, message: result.error ?? 'The outbound-write hold refused the request.' }
  if (result.error) throw new Error(result.error)
  // An HTTP 2xx whose decoded body says `Success: false` is a rejection, not a send: recording it as sent would store a hash Mintsoft does not hold and
  // the field would never be offered again. Only an EXPLICIT false counts (a body that does not say is the long-standing "accepted").
  const body = result.data
  if (typeof body === 'object' && body !== null && !Array.isArray(body) && (body as { Success?: unknown }).Success === false) {
    const message = (body as { Message?: unknown }).Message
    throw new MintsoftContentRefusedError(`Mintsoft rejected the content update${typeof message === 'string' && message.trim() ? `: ${describeUpstreamBody(message, { max: 300 })}` : ''}`)
  }
  // Success:true is not enough (Mintsoft answers it, with "Nothing to update/add", for a body it ignored): read the product back.
  const message = isRecord(body) && typeof body.Message === 'string' ? body.Message : ''
  const nothingToUpdate = /nothing to update/i.test(message)
  const readBack = await mintsoftRequest<unknown>(`/api/Product/${encodeURIComponent(update.externalProductId.trim())}`)
  if (readBack.error || !isRecord(readBack.data)) {
    // Not an answer about the value: a plain error, so nothing is recorded as accepted and the field is offered again.
    throw new Error(`Mintsoft content update could not be verified: ${readBack.error ?? 'the read-back returned no product'}`)
  }
  const missing = MINTSOFT_CONTENT_FIELDS.filter((field) => {
    const sent = update[field]
    if (sent === undefined) return false
    const held = readBack.data && (readBack.data as Record<string, unknown>)[MINTSOFT_CONTENT_WIRE[field].wire]
    return typeof held !== 'string' || held.trim() !== sent.trim()
  })
  if (missing.length > 0) {
    throw new MintsoftContentRefusedError(
      `Mintsoft answered Success:true${nothingToUpdate ? ' ("Nothing to update/add")' : ''} but the read-back does not show the change for: ${missing.map((field) => MINTSOFT_CONTENT_WIRE[field].wire).join(', ')}`,
    )
  }
  return { sent: true }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
