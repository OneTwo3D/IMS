/**
 * THE XERO TAX-RATE MASTER STORE: the only writer of xero_tax_rates and xero_tax_rate_lists.
 *
 * `replaceXeroTaxRateList` runs INSIDE the caller's transaction (the sweeper's connection-fenced one) so the rows, the header and
 * the read-sync last-success stamp commit together or not at all. It replaces the organisation's whole list and removes every
 * other organisation's, so a list read from a previous binding can never stand for the one now connected, not even after a
 * rebind back.
 */

import type { Prisma } from '@/app/generated/prisma/client'
import { lockAccountingMappingSelection } from '@/lib/integration-plugin-selection-lock'
import { digestTaxRateList, type NormalisedXeroTaxRate } from './tax-rate-list'

const CONNECTOR = 'xero'

export type ReplaceXeroTaxRateListResult =
  | { stored: true; rowCount: number; digest: string }
  /** A newer list of the same organisation is already stored (an overlapping sweep committed first). Nothing was written. */
  | { stored: false; reason: 'older-read'; storedFetchedAt: Date; attemptedFetchedAt: Date }

/**
 * `input.fetchedAt` is the instant the READ STARTED (taken before the Xero GET), not the time of the write: it is the monotonic
 * stamp that orders overlapping sweeps. Under the transaction's mapping-selection lock (two replaces of one connector cannot
 * interleave) a replace whose stamp is OLDER than the stored header's, for the same organisation, is refused and writes nothing,
 * so a slow older read that commits last can never put an old list (and a fresh-looking success stamp) over a newer one. An equal
 * stamp is accepted (it is the same read, or an idempotent re-run), so sweeps that do not overlap behave as before.
 */
export async function replaceXeroTaxRateList(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; fetchedAt: Date; rows: readonly NormalisedXeroTaxRate[] },
): Promise<ReplaceXeroTaxRateListResult> {
  if (input.tenantId.trim() === '') throw new Error('a Xero tax-rate list needs the organisation it was read from')
  if (input.rows.length === 0) throw new Error('refusing to store an empty Xero tax-rate list')
  // The fence takes this lock too; it is re-entrant within the transaction, and taking it here makes the compare-and-set below
  // safe for any caller of the store, not only the fenced sweep.
  await lockAccountingMappingSelection(tx as never, 'xero')
  const stored = await tx.xeroTaxRateList.findFirst({ where: { connector: CONNECTOR, tenantId: input.tenantId }, select: { fetchedAt: true } })
  if (stored !== null && stored.fetchedAt.getTime() > input.fetchedAt.getTime()) {
    return { stored: false, reason: 'older-read', storedFetchedAt: stored.fetchedAt, attemptedFetchedAt: input.fetchedAt }
  }
  const digest = digestTaxRateList(input.tenantId, input.rows)
  // Everything is replaced inside the caller's transaction: a reader sees the previous list and header, or this one, never a mix.
  await tx.xeroTaxRateList.deleteMany({ where: { connector: CONNECTOR } })
  await tx.xeroTaxRate.deleteMany({ where: { connector: CONNECTOR } })
  await tx.xeroTaxRate.createMany({
    data: input.rows.map((row) => ({
      connector: CONNECTOR,
      tenantId: input.tenantId,
      taxType: row.taxType,
      name: row.name,
      status: row.status,
      reportTaxType: row.reportTaxType,
      effectiveRate: row.effectiveRate,
      displayTaxRate: row.displayTaxRate,
      components: row.components,
      canApplyToAssets: row.canApply.assets,
      canApplyToEquity: row.canApply.equity,
      canApplyToExpenses: row.canApply.expenses,
      canApplyToLiabilities: row.canApply.liabilities,
      canApplyToRevenue: row.canApply.revenue,
      fetchedAt: input.fetchedAt,
    })),
  })
  await tx.xeroTaxRateList.create({ data: { connector: CONNECTOR, tenantId: input.tenantId, fetchedAt: input.fetchedAt, rowCount: input.rows.length, digest } })
  return { stored: true, rowCount: input.rows.length, digest }
}
