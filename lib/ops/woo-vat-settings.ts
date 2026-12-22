/**
 * THE DEPLOYMENT'S VAT SETTINGS FOR A REPLAYED REHEARSAL (`rehearse:woo-import -- --vat-settings <file>`). Pure.
 *
 * A throwaway database has no IOSS / DDP accounts, no reverse-charge sales tax type and no stored Xero tax-rate list, so without them every scheme order
 * is held whatever the deployment would do. The operator writes them into a small JSON file; nothing is read from a live database, and the file holds no
 * secret. A refusal names the key, never the value: a file given by mistake (an env file, say) is not echoed.
 */
import { parseGiftCardCutIn, parseRegimeMode } from '@/lib/domain/accounting/eu-vat-settings'
import { NO_VAT_TAX_TYPE, TAX_TYPE_RE } from '@/lib/tax/eu-vat-seed'
import { VAT_ACCOUNT_SHAPE } from '@/lib/ops/woo-recording'

export type WooVatSettings = {
  regimeMode: 'adopt_plugin' | 'decide'
  /** The ordinary accounts an invoice posts to: the treatment refuses one whose goods or shipping would be left off it. */
  salesAccount: string
  shippingAccount: string
  discountAccount?: string
  iossAccount: string
  ddpAccount: string
  feeAccount?: string
  roundingAccount?: string
  giftCardFlagCutIn?: string
  reverseChargeSalesTaxType?: string
  /** The Xero tax types the deployment's stored list proves: the scheme posting types and the reverse-charge sales type. */
  xeroTaxRates: Array<{ taxType: string; ratePct: number }>
}

const KEYS = ['regimeMode', 'salesAccount', 'shippingAccount', 'discountAccount', 'iossAccount', 'ddpAccount', 'feeAccount', 'roundingAccount', 'giftCardFlagCutIn', 'reverseChargeSalesTaxType', 'xeroTaxRates']

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const isTaxType = (value: unknown): value is string => typeof value === 'string' && TAX_TYPE_RE.test(value) && value.toUpperCase() !== NO_VAT_TAX_TYPE

/** Throws on anything the file should not say. */
export function parseWooVatSettings(value: unknown): WooVatSettings {
  if (!isObject(value)) throw new Error('the VAT settings must be a JSON object')
  if (Object.keys(value).some((key) => !KEYS.includes(key))) throw new Error(`the VAT settings hold an unknown key; only ${KEYS.join(', ')} are read`)
  const account = (key: string, required: boolean): string | undefined => {
    const raw = value[key]
    if (raw === undefined && !required) return undefined
    if (typeof raw !== 'string' || !VAT_ACCOUNT_SHAPE.test(raw)) throw new Error(`"${key}" must be an account code of one to six digits, as text`)
    return raw
  }
  const salesAccount = account('salesAccount', true)!
  const shippingAccount = account('shippingAccount', true)!
  const discountAccount = account('discountAccount', false)
  const iossAccount = account('iossAccount', true)!
  const ddpAccount = account('ddpAccount', true)!
  if (iossAccount === ddpAccount) throw new Error('"iossAccount" and "ddpAccount" must be different accounts')
  const feeAccount = account('feeAccount', false)
  const roundingAccount = account('roundingAccount', false)
  const mode = value.regimeMode === undefined ? parseRegimeMode(undefined) : typeof value.regimeMode === 'string' && value.regimeMode !== '' ? parseRegimeMode(value.regimeMode) : null
  if (mode === null) throw new Error('"regimeMode" must be "adopt_plugin" or "decide"')
  const cutIn = value.giftCardFlagCutIn
  if (cutIn !== undefined && (typeof cutIn !== 'string' || parseGiftCardCutIn(cutIn).state !== 'ok')) throw new Error('"giftCardFlagCutIn" must be a date (YYYY-MM-DD) or an instant with a zone')
  const reverseCharge = value.reverseChargeSalesTaxType
  if (reverseCharge !== undefined && !isTaxType(reverseCharge)) throw new Error('"reverseChargeSalesTaxType" must be a tax type code')
  const rates = value.xeroTaxRates
  if (!Array.isArray(rates) || rates.length === 0) throw new Error('"xeroTaxRates" must be a non-empty list of {"taxType", "ratePct"}')
  const xeroTaxRates = rates.map((raw: unknown, index) => {
    const entry = isObject(raw) ? raw : {}
    const { taxType, ratePct } = entry
    if (Object.keys(entry).some((key) => key !== 'taxType' && key !== 'ratePct') || !isTaxType(taxType) || typeof ratePct !== 'number' || !(ratePct >= 0 && ratePct < 100)) {
      throw new Error(`"xeroTaxRates" entry ${index + 1} must be {"taxType": "...", "ratePct": 0}`)
    }
    return { taxType, ratePct }
  })
  if (new Set(xeroTaxRates.map((r) => r.taxType)).size !== xeroTaxRates.length) throw new Error('"xeroTaxRates" names a tax type twice')
  return {
    regimeMode: mode,
    salesAccount,
    shippingAccount,
    ...(discountAccount !== undefined ? { discountAccount } : {}),
    iossAccount,
    ddpAccount,
    ...(feeAccount !== undefined ? { feeAccount } : {}),
    ...(roundingAccount !== undefined ? { roundingAccount } : {}),
    ...(cutIn !== undefined ? { giftCardFlagCutIn: cutIn as string } : {}),
    ...(reverseCharge !== undefined ? { reverseChargeSalesTaxType: reverseCharge as string } : {}),
    xeroTaxRates,
  }
}

/** The settings rows the throwaway database is given. */
export function wooVatSettingRows(settings: WooVatSettings): Array<[string, string]> {
  const rows: Array<[string, string | undefined]> = [
    ['eu_vat_regime_mode', settings.regimeMode],
    ['xero_sales_account', settings.salesAccount],
    ['xero_shipping_account', settings.shippingAccount],
    ['xero_discount_account', settings.discountAccount],
    ['xero_eu_vat_ioss_account', settings.iossAccount],
    ['xero_eu_vat_ddp_account', settings.ddpAccount],
    ['xero_eu_fee_account', settings.feeAccount],
    ['xero_rounding_difference_account', settings.roundingAccount],
    ['eu_vat_gift_card_flag_cut_in', settings.giftCardFlagCutIn],
    ['accounting_reverse_charge_sales_tax_type', settings.reverseChargeSalesTaxType],
  ]
  return rows.filter((row): row is [string, string] => row[1] !== undefined)
}
