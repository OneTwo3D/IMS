/** Product detail page: view/edit mode and Bill of Materials dirty-state helpers (UI only). */

/** The page opens read-only; `?edit=1` (or `true`) opens the form, but only for roles that may edit. */
export function resolveProductPageEditMode(
  editParam: string | string[] | undefined,
  canEdit: boolean,
): boolean {
  if (!canEdit) return false
  const value = Array.isArray(editParam) ? editParam[0] : editParam
  return value === '1' || value === 'true'
}

export type BomLineDraft = { componentId: string; qty: string }

/** Rows that would actually be saved: a component picked and a quantity above zero. */
export function savableBomLines(lines: BomLineDraft[]): BomLineDraft[] {
  return lines.filter((l) => l.componentId && Number(l.qty) > 0)
}

/** True when the savable component list differs from the last saved one (order and quantity numerically). */
export function bomLinesDirty(saved: BomLineDraft[], current: BomLineDraft[]): boolean {
  const a = savableBomLines(saved)
  const b = savableBomLines(current)
  if (a.length !== b.length) return true
  return a.some((line, i) => line.componentId !== b[i].componentId || Number(line.qty) !== Number(b[i].qty))
}

export const BOM_UNSAVED_MESSAGE = 'You have unsaved Bill of Materials changes. Leave without saving them?'
