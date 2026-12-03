/**
 * Xero TaxRate payload builder and reads. The write (push IMS TaxRates to Xero) is RETIRED: Xero is the tax-rate master.
 *
 * Multi-component IMS TaxRates can't be expressed as multiple per-line TaxTypes
 * on the invoice payload without distorting the goods total or per-component
 * tax base (see PR #184). Instead, the IMS TaxRate is mirrored to a Xero
 * TaxRate whose TaxComponents define the breakdown. Then per-invoice IMS
 * sends one parent accountingTaxType for that rate, and Xero handles the
 * component-level VAT-return reporting.
 *
 * This module wraps Xero's POST /TaxRates endpoint. Xero matches by Name, so
 * the call is idempotent for the same Name + Status — re-running an unchanged
 * sync is safe.
 */

import { xeroGet } from './api'
import { TAX_RATE_MASTER_REFUSAL } from '@/lib/accounting/tax-rate-master'

export type XeroTaxComponent = {
  Name: string
  Rate: number
  IsCompound?: boolean
  IsNonRecoverable?: boolean
}

export type XeroTaxRate = {
  Name: string
  ReportTaxType?: string
  TaxComponents: XeroTaxComponent[]
  Status?: 'ACTIVE' | 'DELETED' | 'ARCHIVED'
}

export type ImsTaxRateComponentForXero = {
  name: string
  rate: number
  compoundOnPrevious: boolean
  /** Currently unused on Xero's side (the parent ReportTaxType maps to the IMS
   *  rate's accountingTaxType); reserved for future per-component reporting. */
  accountingTaxType?: string | null
}

/**
 * Build the Xero TaxRate payload from an IMS TaxRate + active components.
 *
 * Xero rates are percent (e.g. 5 for 5%); IMS stores them as decimals (e.g.
 * 0.05). Convert here so the helper accepts IMS-shaped input.
 */
export function buildXeroTaxRatePayload(input: {
  name: string
  reportTaxType?: string | null
  components: ImsTaxRateComponentForXero[]
  status?: 'ACTIVE' | 'ARCHIVED'
}): XeroTaxRate {
  return {
    Name: input.name,
    ReportTaxType: input.reportTaxType ?? undefined,
    TaxComponents: input.components.map((component) => ({
      Name: component.name,
      // IMS rates are decimals (0.05) — Xero expects percent (5).
      Rate: Math.round(component.rate * 100 * 10000) / 10000,
      IsCompound: component.compoundOnPrevious ? true : undefined,
    })),
    Status: input.status ?? 'ACTIVE',
  }
}

/**
 * RETIRED WRITER: this no longer calls Xero. Xero is the tax-rate master (lib/accounting/tax-rate-master.ts), so the POST /TaxRates that
 * used to live here is gone and no caller remains; the function stays so a stray caller gets the refusal instead of a missing export.
 */
export async function putXeroTaxRate(
  _input: {
    name: string
    reportTaxType?: string | null
    components: ImsTaxRateComponentForXero[]
    status?: 'ACTIVE' | 'ARCHIVED'
  },
  _opts?: { idempotencyKey?: string },
): Promise<{ success: boolean; taxType?: string; error?: string }> {
  return { success: false, error: TAX_RATE_MASTER_REFUSAL }
}

/**
 * Fetch the live Xero TaxRates (with their TaxComponents) for drift detection.
 * Excludes DELETED/ARCHIVED rates so a deleted Xero rate reads as missing-on-xero
 * rather than a phantom match. Throws on an API failure so the sweeper can record
 * the run as errored rather than silently report "no drift".
 */
export async function fetchXeroTaxRates(): Promise<XeroTaxRate[]> {
  const res = await xeroGet<{ TaxRates?: XeroTaxRate[] }>('TaxRates')
  if (!res.ok || !res.data) {
    throw new Error(res.error ?? `Failed to fetch Xero tax rates (status ${res.status})`)
  }
  return (res.data.TaxRates ?? []).filter((rate) => rate.Status !== 'DELETED' && rate.Status !== 'ARCHIVED')
}

/**
 * The UNFILTERED body of GET /TaxRates (every rate, every status, every field), for the tax-rate master store, which validates it
 * strictly before keeping any of it (tax-rate-list.ts). GET only. Throws on an API failure so the sweep records an error instead
 * of storing nothing and calling it success.
 */
export async function fetchXeroTaxRatesBody(): Promise<unknown> {
  const res = await xeroGet<unknown>('TaxRates')
  if (!res.ok || res.data === undefined || res.data === null) {
    throw new Error(res.error ?? `Failed to fetch Xero tax rates (status ${res.status})`)
  }
  return res.data
}
