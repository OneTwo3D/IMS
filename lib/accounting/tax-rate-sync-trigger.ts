/**
 * RETIRED WRITER. This used to queue a Xero TaxRate sync (TAX_RATE_SYNC) when an IMS TaxRate with components was created or edited.
 * The accounting system is the tax-rate master (lib/accounting/tax-rate-master.ts), so saving a rate in IMS queues nothing: this
 * returns the refusal and enqueues no row. Callers still call it, so a future re-enable is a visible change to this one function
 * rather than a new call site, and the refusal is on record in one place.
 */

import { refuseTaxRateWrite, type TaxRateWriteRefusal } from '@/lib/accounting/tax-rate-master'

type TaxRateForSync = {
  id: string
  name: string
  accountingTaxType: string | null
  components: Array<{
    name: string
    rate: number
    compoundOnPrevious: boolean
    accountingTaxType: string | null
    active: boolean
  }>
}

export async function maybeQueueTaxRateSync(_taxRate: TaxRateForSync): Promise<TaxRateWriteRefusal> {
  return refuseTaxRateWrite()
}
