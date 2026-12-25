/**
 * THE DIGEST OF THE SKU-RENAMES LIST THE FIRST LOAD RAN WITH.
 *
 * The apply records it once on the run record's `facts` (key `skuRenamesSha256`), taken from the prepared report's own `sku-renames` input, so the reconciliation pack can check the list its Qoblex
 * export manifest names (`skuRenames.sha256`) is the very list the first load ran with. A run WITHOUT a list records the sentinel `none` (so "no list" is told apart from "applied before the fact
 * existed"); a run from before the fact has nothing recorded: the pack then keeps its by-SKU check (a rename whose FROM spelling IMS still holds).
 *
 * LIMIT: a list supplied as several files is recorded as the combined digest the prepared report carries for a multi-file input, which the single file an export manifest names can never match
 * (R14 then reads SKU_RENAMES_NOT_FIRST_LOAD). Give the first load, and name in the manifest, ONE sku-renames file.
 */
export const SKU_RENAMES_SHA256_FACT = 'skuRenamesSha256'
/** The value recorded when the first load ran without a sku-renames list. */
export const SKU_RENAMES_NONE = 'none'

const SHA256_RE = /^[0-9a-f]{64}$/

/**
 * What the apply records: the digest of the list, or the sentinel `none` when the run had no sku-renames input at all. null (record nothing) only for an input whose digest is not a
 * SHA-256, which cannot be bound to anything.
 */
export function skuRenamesFactOf(report: { inputs?: ReadonlyArray<{ dataset: string; sha256: string }> }): string | null {
  const input = (report.inputs ?? []).find((i) => i.dataset === 'sku-renames')
  if (input === undefined) return SKU_RENAMES_NONE
  return SHA256_RE.test(input.sha256) ? input.sha256 : null
}
