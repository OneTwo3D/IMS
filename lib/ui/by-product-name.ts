/**
 * The default order of on-screen lists that show the product name first: name (ignoring case), then SKU, then id,
 * so that rows never swap between pages. No imports: safe in server and browser code. Screen order only: exports,
 * documents, the scanner API and anything whose logic reads an order keep their own.
 */
export function compareText(a: string | null | undefined, b: string | null | undefined): number {
  return (a ?? '').localeCompare(b ?? '', 'en', { sensitivity: 'base' })
}

/** For report rows. Sort an already SKU-ordered list with it: the sort is stable, so SKU stays the tie-break. */
export function compareProductName(a: { productName: string }, b: { productName: string }): number {
  return compareText(a.productName, b.productName)
}

export function compareNameSkuId(a: { name: string | null; sku: string; id: string }, b: { name: string | null; sku: string; id: string }): number {
  return compareText(a.name, b.name) || a.sku.localeCompare(b.sku) || a.id.localeCompare(b.id)
}
