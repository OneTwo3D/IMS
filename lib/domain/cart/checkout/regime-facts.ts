import type { Prisma } from '@/app/generated/prisma/client'
import { getAccountingSettings } from '@/lib/accounting'
import type { db } from '@/lib/db'
import { normaliseDestination, type RateMappingFact } from '@/lib/domain/accounting/eu-vat-regime'
import type { CompleteQuote } from '../quote/types'
import type { RegimeAccounts } from './regime-input'

/** What the VAT decision of a cart order reads beside its quote: the IMS rates of the quote's tax, and the accounts of the VAT line. */

export async function readRateMappings(client: Prisma.TransactionClient | typeof db, quote: CompleteQuote): Promise<Map<string, RateMappingFact>> {
  const ids = quote.totals.taxByRate.flatMap((entry) => (entry.taxRateId === null ? [] : [entry.taxRateId]))
  const rows = await client.taxRate.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, rate: true, active: true, countryCode: true, reportingCategory: true, schemePostingTaxType: true },
  })
  return new Map(rows.map(({ id, rate, countryCode, ...row }) => [id, {
    state: 'mapped', imsRateId: id, rate: rate.toString(), countryCode: countryCode === null ? null : normaliseDestination(countryCode), ...row,
  }]))
}

/** Read before a transaction is opened: the settings are read over the pool. */
export async function readRegimeAccounts(): Promise<RegimeAccounts> {
  return regimeAccountsOf(await getAccountingSettings())
}

export function regimeAccountsOf(settings: Awaited<ReturnType<typeof getAccountingSettings>>): RegimeAccounts {
  return { ioss: settings.euVatIossAccount || null, ddp: settings.euVatDdpAccount || null }
}
