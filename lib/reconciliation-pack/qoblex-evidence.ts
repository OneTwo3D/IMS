/**
 * WHAT THE QOBLEX READ SKIPPED, DROPPED, READ AS ZERO OR RENAMED, as evidence entries (REPORTED_NOT_JUDGED: they sit in the `outOfPopulation`
 * bucket and never decide an outcome).
 *
 * The native column map and the first load's decisions change what is compared: rows are skipped (a Deleted product, a kit or non-inventory item that
 * holds no stock), ghost rows are dropped, a blank stock total over blank-or-zero warehouse cells is read as 0 on hand (blankStockIsZero), and the first
 * load's SKU renames are applied. The first-load ingest reports all of it (rowsSkipped, notes); this module hands it to the reader of the report, so an
 * export fault that reads as 0 or a row that vanished is visible and not agreed on by construction. An entry's key is `SKU|<marker>` (or
 * `<marker>|<detail>...`), the marker naming what happened:
 *
 *   qoblex-blank-as-zero   R2   the SKU's stock was read as 0 on hand because the total was blank and every cell blank or zero (value 0).
 *   qoblex-ghost-row       R2   a ghost row of the SKU was dropped (value: its quantity, zero or blank, so 0); R14 lists the same for the products part.
 *   qoblex-accepted-ghost  R2   `SKU|qoblex-accepted-ghost|<cell>` (cell `total` or a warehouse code), value the quantity: a ghost row that HOLDS stock and was dropped, accepted by the owner's accepted-ghost list (SKU and every quantity equal); one entry per accepted quantity. R14 lists the same for the products part (the total).
 *   qoblex-accepted-ghost-unused R14 `SKU|qoblex-accepted-ghost-unused`: a SKU of the accepted-ghost list that matched no ghost row (stale, mistyped, or its quantity changed so the ghost is flagged again).
 *   qoblex-rows-skipped    R14  `qoblex-rows-skipped|<part>|<what skipped them>|<count>`: how many rows the map left out of a part.
 *   qoblex-sku-renamed     R14  `FROM|qoblex-sku-renamed|TO`: the first load's rename applied to the export; the export's SKU is compared as TO.
 *   qoblex-sku-renames-digest R14 `qoblex-sku-renames-digest|matches-first-load` (the manifest's list is the one the first load recorded) or `qoblex-sku-renames-digest|not-recorded` (the first load recorded no digest: only the check below binds the list).
 *   qoblex-sku-rename-from-in-ims R14 `FROM|qoblex-sku-rename-from-in-ims|TO`: an applied rename whose FROM spelling IMS STILL holds, so IMS does not carry the rename: the list is not the one the first load ran with (the first load's run record keeps no digest of its sku-renames input, so that is the only binding the pack can check).
 *   qoblex-sku-rename-unused R14 `FROM|qoblex-sku-rename-unused`: a listed rename that changed no SKU cell of the export (a typo, or a SKU the export lacks).
 */

import type { CompareEntry } from '@/lib/reconciliation-pack/compare'
import { SKU_RENAMES_NONE } from '@/lib/first-load/sku-renames-fact'
import { skuKey } from '@/lib/first-load/validate'
import { keyToken, type KeyPart } from '@/lib/reconciliation-pack/identity'
import { ACCEPTED_GHOST_TOTAL } from '@/lib/reconciliation-pack/accepted-ghosts'
import type { QoblexDatasetEvidence, QoblexReadEvidence } from '@/lib/reconciliation-pack/qoblex-source'

const sku = (raw: string): KeyPart => ({ kind: 'sku', raw })
const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'other'

const listed = (key: KeyPart[], vendor: string | null): CompareEntry => ({ key: keyToken(key), ims: null, vendor, delta: null, imsCurrency: null, vendorCurrency: null, imsPresent: false, vendorPresent: true })

const unique = (skus: readonly string[]): string[] => [...new Set(skus)].sort()

/** The ghost rows that hold no stock (their value is 0 or blank): every one that holds stock is accepted (listed below) or the part is unreadable. */
const zeroGhosts = (data: QoblexDatasetEvidence): string[] => unique(data.ghostRows.filter((g) => g.accepted === undefined).map((g) => g.sku))

/** One entry per quantity of each accepted ghost row: `SKU|qoblex-accepted-ghost|<cell>`, valued with the accepted quantity. */
function acceptedGhostEntries(data: QoblexDatasetEvidence): CompareEntry[] {
  const out: CompareEntry[] = []
  for (const ghost of [...data.ghostRows].sort((a, b) => a.sku.localeCompare(b.sku))) {
    for (const { cell, quantity } of ghost.accepted ?? []) {
      out.push(listed([sku(ghost.sku), sku('qoblex-accepted-ghost'), cell === ACCEPTED_GHOST_TOTAL ? sku('total') : { kind: 'warehouse', raw: cell }], quantity))
    }
  }
  return out
}

/** R2 (quantity, a decimal value): the SKUs read as zero and the zero ghost rows of the stock part. */
export function stockEvidenceEntries(evidence: QoblexReadEvidence): CompareEntry[] {
  const out: CompareEntry[] = []
  for (const name of unique(evidence.stock.blankAsZero)) out.push(listed([sku(name), sku('qoblex-blank-as-zero')], '0'))
  // A ghost that holds stock makes the part unreadable (QOBLEX_GHOST_STOCK) unless the owner accepted it, so every other ghost listed here has a blank-or-zero total AND blank-or-zero cells: its value is 0.
  for (const name of zeroGhosts(evidence.stock)) out.push(listed([sku(name), sku('qoblex-ghost-row')], '0'))
  out.push(...acceptedGhostEntries(evidence.stock))
  return out
}

/**
 * R14 (presence): the applied renames IMS does not carry. The pack cannot compare the list's digest with the first load's (the run record does not keep
 * it), so a rename whose FROM spelling IMS still holds is flagged: the first load renamed it, so IMS should hold only TO.
 */
export function renameBindingEntries(evidence: QoblexReadEvidence, imsSkus: ReadonlySet<string>): CompareEntry[] {
  // SKUs compare case-insensitively (the first load's own key), so IMS holding `old-1` still holds the FROM `OLD-1`.
  const held = new Set([...imsSkus].map((s) => skuKey(s)))
  return [...evidence.skuRenames]
    .filter((rename) => rename.cells > 0 && held.has(skuKey(rename.from)))
    .sort((a, b) => a.from.localeCompare(b.from))
    .map((rename) => listed([sku(rename.from), sku('qoblex-sku-rename-from-in-ims'), sku(rename.to)], null))
}

/**
 * R14: the sku-renames list the export manifest names against the fact the first load recorded at apply. `recorded` is the digest of the list the first load ran with, the sentinel `none`
 * (it ran without one), or null (nothing recorded: no run record, or a run from before the fact; nothing is judged and the by-SKU check above stays the only binding, and a named list says so
 * in the evidence: `qoblex-sku-renames-digest|not-recorded`). The manifest's side is its list's digest, or `none` when it names no list; two sides that are not the same (a digest and another
 * digest, a digest and `none`, `none` and a digest) are not the same first load: `differs`.
 */
export function renameDigestBinding(evidence: QoblexReadEvidence, recorded: string | null): { differs: boolean; entries: CompareEntry[] } {
  const named = evidence.skuRenamesSha256 ?? null
  if (recorded === null) return { differs: false, entries: named === null ? [] : [listed([sku('qoblex-sku-renames-digest'), sku('not-recorded')], null)] }
  if ((named ?? SKU_RENAMES_NONE) !== recorded) return { differs: true, entries: [] }
  return { differs: false, entries: named === null ? [] : [listed([sku('qoblex-sku-renames-digest'), sku('matches-first-load')], null)] }
}

/** R14 (presence): the ghost rows of the products part, the rows each part skipped, and the first load's renames. No values. */
export function coverageEvidenceEntries(evidence: QoblexReadEvidence): CompareEntry[] {
  const out: CompareEntry[] = []
  for (const name of zeroGhosts(evidence.products)) out.push(listed([sku(name), sku('qoblex-ghost-row')], null))
  out.push(...acceptedGhostEntries(evidence.products))
  for (const name of [...(evidence.acceptedGhostsUnused ?? [])].sort()) out.push(listed([sku(name), sku('qoblex-accepted-ghost-unused')], null))
  for (const [part, data] of [['products', evidence.products], ['stock', evidence.stock]] as const) {
    const byKind = new Map<string, number>()
    for (const [kind, count] of Object.entries(data.rowsSkipped)) byKind.set(slug(kind), (byKind.get(slug(kind)) ?? 0) + count)
    for (const [kind, count] of [...byKind.entries()].sort()) out.push(listed([sku('qoblex-rows-skipped'), sku(part), sku(kind), sku(String(count))], null))
  }
  for (const rename of [...evidence.skuRenames].sort((a, b) => a.from.localeCompare(b.from))) {
    out.push(rename.cells === 0 ? listed([sku(rename.from), sku('qoblex-sku-rename-unused')], null) : listed([sku(rename.from), sku('qoblex-sku-renamed'), sku(rename.to)], null))
  }
  return out
}
