import type { AttributeAssignmentInput } from '@/lib/domain/product-master/taxonomy/attributes'

/**
 * WHAT IS TYPED AT AN ATTRIBUTE AND NOT SAVED: what the product held when it was typed, and what it holds once saved. A row added and not filled in yet is a draft of nothing over nothing.
 * `names`: of the products picked, for their lines until the page has them.
 */
export type AttributeDraft = { base: AttributeAssignmentInput[]; entries: AttributeAssignmentInput[]; names?: Record<string, string> }

const canonical = (entries: readonly AttributeAssignmentInput[]) => entries
  .map((entry) => JSON.stringify([entry.attributeId, entry.valueId ?? null, entry.number === undefined ? null : String(entry.number), entry.yesNo ?? null, entry.linkedProductId ?? null, Object.entries(entry.text ?? {}).sort()]))
  .sort()
  .join('\n')

export const sameEntries = (a: readonly AttributeAssignmentInput[], b: readonly AttributeAssignmentInput[]): boolean => canonical(a) === canonical(b)

export const attributeDraftChanged = (draft: AttributeDraft | undefined): boolean => draft !== undefined && !sameEntries(draft.base, draft.entries)

export const heldOf = (held: readonly AttributeAssignmentInput[], attributeId: string): AttributeAssignmentInput[] => held.filter((entry) => entry.attributeId === attributeId)
