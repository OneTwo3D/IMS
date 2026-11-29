/**
 * THE DIGEST OF THE SKU-RENAMES LIST THE FIRST LOAD RAN WITH.
 *
 * The apply records it once on the run record's `facts` (key `skuRenamesSha256`), taken from the prepared report's own `sku-renames` input, so the reconciliation pack can check the list its Qoblex
 * export manifest names (`skuRenames.sha256`) is the very list the first load ran with. A run without a list records nothing, and a run from before the fact has none: the pack then keeps its
 * by-SKU check (a rename whose FROM spelling IMS still holds).
 */
export const SKU_RENAMES_SHA256_FACT = 'skuRenamesSha256'

const SHA256_RE = /^[0-9a-f]{64}$/

/** The sku-renames input's SHA-256 from a prepared report, or null when the run had no list (or the digest is not a SHA-256). */
export function skuRenamesDigestOf(report: { inputs?: ReadonlyArray<{ dataset: string; sha256: string }> }): string | null {
  const input = (report.inputs ?? []).find((i) => i.dataset === 'sku-renames')
  return input !== undefined && SHA256_RE.test(input.sha256) ? input.sha256 : null
}
