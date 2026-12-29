import type { AttributeAssignmentInput } from '@/lib/domain/product-master/taxonomy/attributes'

/**
 * WHAT IS TYPED AT AN ATTRIBUTE AND NOT SAVED: what the product held when it was typed, and what it holds once saved. A row added and not filled in yet is a draft of nothing over nothing.
 * `names`: of the products picked, for their lines until the page has them.
 */
export type AttributeDraft = { base: AttributeAssignmentInput[]; entries: AttributeAssignmentInput[]; names?: Record<string, string> }

/** A decimal number as its value: "3.50" and "3.5" are one, which is how the server stores them. Anything else stays as written. */
function numberValue(value: number | string): string {
  const written = String(value).trim()
  const parts = /^(-?)0*(\d+)(?:\.(\d*?)0*)?$/.exec(written)
  if (!parts) return written
  const [, sign, whole, fraction = ''] = parts
  return `${sign && (whole !== '0' || fraction) ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`
}

const canonical = (entries: readonly AttributeAssignmentInput[]) => entries
  .map((entry) => JSON.stringify([entry.attributeId, entry.valueId ?? null, entry.number === undefined ? null : numberValue(entry.number), entry.yesNo ?? null, entry.linkedProductId ?? null, Object.entries(entry.text ?? {}).sort()]))
  .sort()
  .join('\n')

export const sameEntries = (a: readonly AttributeAssignmentInput[], b: readonly AttributeAssignmentInput[]): boolean => canonical(a) === canonical(b)

export const attributeDraftChanged = (draft: AttributeDraft | undefined): boolean => draft !== undefined && !sameEntries(draft.base, draft.entries)

export const heldOf = (held: readonly AttributeAssignmentInput[], attributeId: string): AttributeAssignmentInput[] => held.filter((entry) => entry.attributeId === attributeId)

/** Whether anything typed at an attribute waits to be saved: only what has a field on the screen. An attribute deleted meanwhile, or taxonomy gone to WooCommerce, leaves nothing to save. */
export function unsavedAttributes(drafts: Partial<Record<string, AttributeDraft>>, taxonomy: { attributes: readonly { id: string }[] } | null, writable: boolean): boolean {
  return writable && taxonomy !== null && taxonomy.attributes.some((attribute) => attributeDraftChanged(drafts[attribute.id]))
}
