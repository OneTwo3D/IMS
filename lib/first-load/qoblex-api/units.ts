/**
 * PURE reading of Qoblex's units of measure. A Qoblex purchase order line and its receipt lines state `quantity`, `received_quantity` and `price` per PACK of the unit
 * named in `quantity_unit`; IMS keeps quantities and unit costs per PIECE. Used by the first load (native.ts) and by the daily copy (lib/qoblex-delta), so both turn
 * the same figures into pieces and refuse the same facts. A unit whose size cannot be told is refused: its packs are never booked as pieces.
 */
import { D } from '../money'

/** One row of GET /v1/account/units_of_measure. */
export interface QxUnit { name?: string | null; base_measurement?: string | null; quantity?: number | null }
export interface QxUnitsResponse { enable_unit_measurements?: boolean | null; units?: QxUnit[] | null }

export type UnitRefusalCode = 'UnitNotInQoblexList' | 'UnitSizesDiffer' | 'UnitBaseNotEach' | 'UnitSizeInvalid'
export type LineUnit =
  | { kind: 'pieces' }
  | { kind: 'pack'; name: string; factor: number }
  | { kind: 'refused'; code: UnitRefusalCode; reason: string }

const key = (name: string | null | undefined): string => (name ?? '').trim().toLowerCase()

/** The unit a line names. "Each", null or blank is pieces. */
export function lineUnit(unitName: string | null | undefined, units: readonly QxUnit[] | null | undefined): LineUnit {
  const wanted = key(unitName)
  if (wanted === '' || wanted === 'each') return { kind: 'pieces' }
  const name = (unitName as string).trim()
  const quoted = JSON.stringify(name)
  const matches = (units ?? []).filter((u) => key(u.name) === wanted)
  if (matches.length === 0) return { kind: 'refused', code: 'UnitNotInQoblexList', reason: `the unit ${quoted} is not in the Qoblex list of units, so its size is unknown` }
  if (matches.some((u) => key(u.base_measurement) !== 'each')) return { kind: 'refused', code: 'UnitBaseNotEach', reason: `the Qoblex unit ${quoted} is not counted in "Each", so it cannot be turned into pieces` }
  const sizes = [...new Set(matches.map((u) => u.quantity))]
  // The same unit listed twice with one size is one unit.
  if (sizes.length > 1) return { kind: 'refused', code: 'UnitSizesDiffer', reason: `Qoblex lists the unit ${quoted} with different sizes (${sizes.join(', ')})` }
  const factor = sizes[0]
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) return { kind: 'refused', code: 'UnitSizeInvalid', reason: `the Qoblex unit ${quoted} has no usable size` }
  return { kind: 'pack', name, factor }
}

/** Packs as pieces, at the 4 places of the IMS quantity columns. */
export function piecesOf(packs: number, factor: number): number {
  return new D(packs).mul(new D(factor)).toDecimalPlaces(4, D.ROUND_HALF_UP).toNumber()
}

/** The price of one piece, unrounded (IMS stores a unit cost at 6 places; a line total computed from this figure is still packs x price). */
export function piecePriceOf(packPrice: number, factor: number): number {
  return new D(packPrice).div(new D(factor)).toNumber()
}
