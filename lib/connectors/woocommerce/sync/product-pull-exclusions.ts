/**
 * SKUs the WooCommerce product pull must never CREATE in IMS.
 *
 * The operator excludes products from IMS on purpose; the pull walks every WooCommerce product
 * (status "any") and used to create an IMS row for each SKU it did not know. The setting
 * `wc_product_pull_excluded_skus` is the operator's list. It gates CREATION only: a product that
 * already exists in IMS keeps being updated exactly as before.
 *
 * Stored as free text, one SKU per line (commas and semicolons also separate, and a JSON array is
 * accepted). Matching is exact after trimming, case-insensitive.
 */
import { db } from '@/lib/db'

export const WC_PRODUCT_PULL_EXCLUDED_SKUS_KEY = 'wc_product_pull_excluded_skus'

/** Upper bound on the stored text, so a pasted file cannot bloat a settings row. */
export const WC_PRODUCT_PULL_EXCLUDED_SKUS_MAX_CHARS = 100_000

/** Normalised form used for matching: trimmed, lower case. */
export function normaliseExcludedSku(sku: unknown): string {
  return typeof sku === 'string' ? sku.trim().toLowerCase() : ''
}

/** Parse the stored text (JSON array or separated list) into a de-duplicated list of trimmed SKUs, original case kept. */
export function parseWcProductPullExcludedSkus(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string') return []
  const text = raw.trim()
  if (text === '') return []
  let parts: string[]
  if (text.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(text)
      parts = Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
    } catch {
      parts = text.split(/[\r\n,;]+/)
    }
  } else {
    parts = text.split(/[\r\n,;]+/)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of parts) {
    const sku = part.trim()
    const key = sku.toLowerCase()
    if (sku === '' || seen.has(key)) continue
    seen.add(key)
    out.push(sku)
  }
  return out
}

/** Validate operator input before it is stored. Returns an error message, or null when acceptable. */
export function validateWcProductPullExcludedSkus(raw: string): string | null {
  if (raw.length > WC_PRODUCT_PULL_EXCLUDED_SKUS_MAX_CHARS) {
    return `The excluded SKU list is too long (maximum ${WC_PRODUCT_PULL_EXCLUDED_SKUS_MAX_CHARS} characters).`
  }
  if (raw.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== 'string')) {
        return 'The excluded SKU list must be one SKU per line, or a JSON array of strings.'
      }
    } catch {
      return 'The excluded SKU list starts with "[" but is not a valid JSON array. Enter one SKU per line.'
    }
  }
  return null
}

/** The set the gate tests against. Empty set = no exclusions. */
export type WcProductPullExclusions = ReadonlySet<string>

export function buildWcProductPullExclusions(raw: string | null | undefined): WcProductPullExclusions {
  return new Set(parseWcProductPullExcludedSkus(raw).map(normaliseExcludedSku))
}

export function isWcProductPullExcluded(exclusions: WcProductPullExclusions, sku: unknown): boolean {
  if (exclusions.size === 0) return false
  const key = normaliseExcludedSku(sku)
  return key !== '' && exclusions.has(key)
}

export async function loadWcProductPullExclusions(): Promise<WcProductPullExclusions> {
  // A plain, unencrypted setting: read the row directly, in the same way the sync's other settings reads do.
  const row = await db.setting.findUnique({ where: { key: WC_PRODUCT_PULL_EXCLUDED_SKUS_KEY } })
  return buildWcProductPullExclusions(row?.value)
}

/**
 * Whether every SKU the pull relied on (those on the list when it STARTED, plus every one it skipped) is still on the stored list. Read inside the transaction that writes the pull's cursors,
 * with a shared row lock, so a concurrent save of the list either committed before this read (and is seen) or waits until the cursor write has
 * committed (and its own cursor reset then runs after it). A false answer means a SKU was removed mid-pull: the pull must NOT write its cursors,
 * or it would re-create the position the save just cleared and the unchanged product would never be imported.
 */
export async function wcProductPullExclusionsStillHold(
  tx: { $queryRaw: (query: TemplateStringsArray, ...values: unknown[]) => PromiseLike<unknown> },
  reliedOn: WcProductPullExclusions,
): Promise<boolean> {
  if (reliedOn.size === 0) return true
  const rows = (await tx.$queryRaw`SELECT value FROM settings WHERE key = ${WC_PRODUCT_PULL_EXCLUDED_SKUS_KEY} FOR SHARE`) as Array<{ value: string | null }>
  const current = buildWcProductPullExclusions(rows[0]?.value)
  for (const sku of reliedOn) if (!current.has(sku)) return false
  return true
}
