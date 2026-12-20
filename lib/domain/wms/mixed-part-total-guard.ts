import { roundTransmittedMoney } from '@/lib/connectors/wms/transmitted-money'
import type { MixedScope } from '@/lib/domain/wms/mixed-scope'

/**
 * MONEY GUARD FOR A MIXED-WAREHOUSE PART (pure, whole minor units).
 *
 * The whole-order payload is checked against the order's total (`payloadTotalMismatchPence`, push-total-guard.ts), but a part is only a share of the order, so that
 * check cannot run on it. This is its equivalent, in two halves, and unlike the whole-order check it BLOCKS: a part whose money does not add up is not sent.
 *
 *  1. PART_TOTAL: the figures actually on the payload (the lines at their unit prices, the shipping, the VAT total, less the discount) add up to the part's total as the
 *     scope computed it, to the penny.
 *  2. SPLIT_TOTAL: the totals of ALL the parts (the warehouse's and every other warehouse's), plus any shipping carried by a part that has already shipped, add up to
 *     what the order's own components come to, to the penny. This is what catches a split that loses or invents a penny (a clamp, an unassigned remainder).
 *
 * It runs in `buildPushInput`, so it applies before anything is claimed (a create parks VALIDATION_FAILED with no remote call and no attempt spent) and to an
 * amendment (refused, nothing sent). A scope with no `reconciliation` (rebuilt from the link's record) and every non-MIXED scope are not judged.
 */
export type MixedPartTotalVerdict =
  | { ok: true }
  | { ok: false; code: 'PART_TOTAL' | 'SPLIT_TOTAL' | 'NEGATIVE_VAT'; driftMinor: number; reason: string }

export type MixedPayloadFigures = {
  lines: Array<{ quantity: number; unitPriceExVat: number }>
  shippingExVat: number
  discountExVat: number
  totalVat: number
}

/** A payload figure is a whole number of minor units to within floating-point noise; anything beyond this is a real difference. */
const NOISE_MINOR = 1e-6

export function checkMixedPartTotals(scope: MixedScope | undefined, payload: MixedPayloadFigures, minorFactor: number, currency = ''): MixedPartTotalVerdict {
  if (!scope || scope.mode !== 'MIXED' || !scope.reconciliation) return { ok: true }
  const rec = scope.reconciliation
  // A part never carries negative VAT: when the parts' raw VAT sums below zero, nonNegativeKeepingTotal cannot balance it and leaves a negative figure on a part, which
  // would still add up. It is not a sendable part: refuse.
  const negative = rec.partVatsMinor.find((vat) => vat < 0)
  if (negative !== undefined || scope.vatMinor < 0) {
    return { ok: false, code: 'NEGATIVE_VAT', driftMinor: Math.max(1, Math.abs(negative ?? scope.vatMinor)), reason: `a part would carry negative VAT (${(Math.min(negative ?? 0, scope.vatMinor) / minorFactor).toFixed(2)}), which the order's fee lines and VAT cannot explain` }
  }
  const shown = (minor: number): string => `${(minor / minorFactor).toFixed(Math.max(0, Math.round(Math.log10(minorFactor))))}${currency ? ` ${currency}` : ''}`
  // The figures the warehouse is actually SENT: the connector rounds every unit price, the shipping, the discount and the VAT total to 2 decimals, so the check runs on those.
  const sent = (value: number): number => roundTransmittedMoney(value) * minorFactor
  const payloadMinor = payload.lines.reduce((sum, line) => sum + line.quantity * sent(line.unitPriceExVat), 0)
    + sent(payload.shippingExVat) + sent(payload.totalVat) - sent(payload.discountExVat)
  const partDiff = payloadMinor - rec.partTotalMinor
  if (!Number.isFinite(partDiff) || Math.abs(partDiff) > NOISE_MINOR) {
    return {
      ok: false,
      code: 'PART_TOTAL',
      driftMinor: Number.isFinite(partDiff) ? Math.max(1, Math.round(Math.abs(partDiff))) : 1,
      reason: `the figures sent for this part come to ${shown(payloadMinor)} but the part's total is ${shown(rec.partTotalMinor)}`,
    }
  }
  const splitMinor = rec.partTotalsMinor.reduce((a, b) => a + b, 0) + rec.carriedElsewhereMinor
  const splitDiff = splitMinor - rec.expectedTotalMinor
  if (splitDiff !== 0) {
    return {
      ok: false,
      code: 'SPLIT_TOTAL',
      driftMinor: Math.max(1, Math.abs(splitDiff)),
      reason: `the parts of the order add up to ${shown(splitMinor)} across its warehouses but the order's goods, shipping and VAT less the discount come to ${shown(rec.expectedTotalMinor)}`,
    }
  }
  return { ok: true }
}

/** The refusal text (fixed wording, figures only): a person checks the order's money, nothing is sent. */
export function mixedPartTotalRefusal(verdict: Extract<MixedPartTotalVerdict, { ok: false }>): string {
  return `Not sent: the part of this mixed-warehouse order for the warehouse does not add up (${verdict.reason}; ${verdict.code === 'PART_TOTAL' ? 'part total' : verdict.code === 'SPLIT_TOTAL' ? 'split total' : 'negative VAT'} mismatch of ${verdict.driftMinor} minor units). Nothing was sent. A person has to check the order's lines, shipping, VAT and discount.`
}
