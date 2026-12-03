/**
 * THE ACCEPTED-GHOST LIST: the owner's written, per-quantity acceptance of the stock a Qoblex GHOST ROW holds.
 *
 * A ghost row (a row of a SKU that also has a typed row, typed Unknown) is dropped by the first load, and when it holds stock (a non-zero total, or
 * non-zero warehouse cells) the first load reports it as a WARNING and does not load that stock. The pack never reads a part that discards stock it was
 * shown (QOBLEX_GHOST_STOCK), which would keep the stock and products parts and R14 inconclusive for the whole parallel run over a loss the owner already
 * ruled on. The owner states each such ghost ONCE, in this list, with the quantities as the first-load report shows them; a ghost row whose SKU AND every
 * quantity equal an entry is reported as an accepted ghost and no longer refuses the part. Any other quantity (a changed cell, a cell added, one gone)
 * is a ghost that is not accepted: QOBLEX_GHOST_STOCK again, so a ghost that grows or moves is never waved through by an old acceptance.
 *
 * THE INPUT is a manifest-referenced file like the first load's SKU renames (`acceptedGhosts: {file, sha256}` in the export manifest), so it is read once,
 * its digest is checked on the bytes read, it sits in the trusted export directory, and a changed file is unreadable rather than silently different.
 * Layout, exactly this header: `sku,cell,quantity,reason`. One row per non-zero quantity the ghost row holds, as the first-load WARNING lists them:
 * `cell` is `TOTAL` (the all-warehouses total cell) or the warehouse code of a cell (`MIL1`); `quantity` a plain non-zero decimal; `reason` is required
 * (who accepted it and why, in the owner's words). A SKU is the export's own text. A repeated (SKU, cell), a zero quantity, a bad cell or SKU, a missing
 * reason or any other header refuses the list (ACCEPTED_GHOSTS_REFUSED).
 *
 * MATCHING compares numbers, not text (`5` equals `5.000000`), and zero cells are not entries (a zero or blank cell is no stock). The products part reads
 * only the total (it lists products, not stock): a ghost there is judged on its TOTAL alone against the entry's TOTAL (none = zero); the stock part judges
 * every cell. A warehouse named `TOTAL` cannot be told apart from the total cell, so a manifest that names this list and a location `TOTAL` is refused (MANIFEST_INCONSISTENT).
 */

import { parseCsvStrict } from '@/lib/first-load/csv'
import { parseSku } from '@/lib/first-load/validate'
import { parseDecimalStrict } from '@/lib/reconciliation-pack/compare'
import { QOBLEX_NAME_RE } from '@/lib/reconciliation-pack/constants'

export const ACCEPTED_GHOSTS_HEADER = ['sku', 'cell', 'quantity', 'reason'] as const
export const ACCEPTED_GHOST_TOTAL = 'TOTAL'

export type GhostCell = { cell: string; quantity: string }
/** SKU -> (cell -> quantity as written). */
export type AcceptedGhostList = { bySku: Map<string, Map<string, GhostCell>> }
export const emptyAcceptedGhosts = (): AcceptedGhostList => ({ bySku: new Map() })

export class AcceptedGhostsRefused extends Error {}
const refuse = (): never => { throw new AcceptedGhostsRefused('ACCEPTED_GHOSTS_REFUSED') }

/** The list as the owner wrote it; anything not exactly the layout above throws AcceptedGhostsRefused. */
export function parseAcceptedGhosts(bytes: Uint8Array): AcceptedGhostList {
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return refuse() }
  let parsed
  try { parsed = parseCsvStrict(text) } catch { return refuse() }
  if (parsed.header.length !== ACCEPTED_GHOSTS_HEADER.length || !ACCEPTED_GHOSTS_HEADER.every((name, i) => parsed.header[i] === name)) return refuse()
  const bySku = new Map<string, Map<string, GhostCell>>()
  for (const record of parsed.rows) {
    if (record.cells.length !== ACCEPTED_GHOSTS_HEADER.length) return refuse()
    if (record.cells.every((cell) => cell.trim() === '')) continue
    const [rawSku, cell, quantity, reason] = record.cells as [string, string, string, string]
    const sku = parseSku(rawSku)
    if (!sku.ok || sku.sku !== rawSku) return refuse()
    if (cell !== ACCEPTED_GHOST_TOTAL && !QOBLEX_NAME_RE.test(cell)) return refuse()
    const value = parseDecimalStrict(quantity)
    if (value === null || value.isZero() || reason.trim() === '') return refuse()
    const cells = bySku.get(rawSku) ?? new Map<string, GhostCell>()
    if (cells.has(cell)) return refuse()
    cells.set(cell, { cell, quantity })
    bySku.set(rawSku, cells)
  }
  return { bySku }
}

/** The non-zero quantities a ghost row holds: its total, and (a wide stock file) each warehouse cell, `CODE=value; ...` as the ingest reports them. null when a quantity is not a plain decimal (never accepted). */
export function ghostQuantities(ghost: { quantity: string; cells: string }): GhostCell[] | null {
  const out: GhostCell[] = []
  const add = (cell: string, quantity: string): boolean => {
    const value = parseDecimalStrict(quantity.trim())
    if (value === null) return quantity.trim() === ''
    if (!value.isZero()) out.push({ cell, quantity: quantity.trim() })
    return true
  }
  if (!add(ACCEPTED_GHOST_TOTAL, ghost.quantity)) return null
  for (const part of ghost.cells === '' ? [] : ghost.cells.split('; ')) {
    const at = part.indexOf('=')
    if (at <= 0 || !add(part.slice(0, at), part.slice(at + 1))) return null
  }
  return out
}

/**
 * The accepted entries a ghost row matches: its SKU is listed and its quantities equal the entry's (numerically, cell by cell, none extra and none missing); each entry is consumed by the first ghost row that matches it (`consumed`), so identical ghost rows beyond the accepted count are not accepted; null when it is not accepted.
 * `totalOnly` is the products part, which reads no warehouse cell.
 */
export function matchAcceptedGhost(list: AcceptedGhostList, ghost: { sku: string; quantity: string; cells: string }, totalOnly: boolean, consumed: Set<string>): GhostCell[] | null {
  const entry = list.bySku.get(ghost.sku)
  // An entry accepts ONE ghost row (per part): a second identical ghost row of the SKU is more stock than was accepted.
  if (entry === undefined || consumed.has(ghost.sku)) return null
  const held = ghostQuantities(ghost)
  if (held === null) return null
  const mine = new Map(held.filter((q) => !totalOnly || q.cell === ACCEPTED_GHOST_TOTAL).map((q) => [q.cell, q.quantity] as const))
  const theirs = [...entry.values()].filter((q) => !totalOnly || q.cell === ACCEPTED_GHOST_TOTAL)
  if (mine.size === 0 || mine.size !== theirs.length) return null
  for (const q of theirs) {
    const have = mine.get(q.cell)
    if (have === undefined || !parseDecimalStrict(have)!.eq(parseDecimalStrict(q.quantity)!)) return null
  }
  consumed.add(ghost.sku)
  return [...mine.entries()].map(([cell, quantity]) => ({ cell, quantity }))
}
