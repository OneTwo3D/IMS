import { db } from '@/lib/db'
import { readWooCoupons } from '@/lib/connectors/woocommerce/cart-reference'
import type { WooGetPort } from '@/lib/reconciliation-pack/woo-source'
import { createStoredWooPort } from '@/lib/tax/vat-difference-run'

import { liveBusinessIdValidator } from '../providers/business-ids'
import { calcuratesShippingProvider } from '../providers/calcurates-shipping'
import { dutifyDutyProvider } from '../providers/dutify-duty'
import { wooBalanceProvider } from '../providers/woo-balances'
import { wooCatalogueSource } from '../providers/woo-catalogue'
import { couponFactsOf, wooRolesSource, wooRulesSource, type CouponIdMaps } from '../providers/woo-reference'
import type { WooIdMaps } from '../rules/parse-woo-rules'
import { CART_DUTY_SETTINGS, CART_EU_FEE_SETTINGS_KEY, readDutyConfig, readStoredEuFeeSettings } from '../settings'
import type { EuFeeConfigFact } from './steps/duty-fees'
import type { QuoteDeps } from './gather-facts'
import type { DutyConfigFact } from './types'

/**
 * THE ENGINE'S LIVE SOURCES: the connected shop (GET only), Calcurates, Dutify (each request billed), VIES and EOS, and the stored duty and EU fee settings.
 * Nothing here holds a test value or a default for a setting that is not stored: a quote without its settings is refused.
 */

export type CartShopSources = Pick<QuoteDeps, 'catalogue' | 'rules' | 'coupons' | 'roles' | 'balances'>

/** The shop's rules, roles and balances over one catalogue read; the caller decides how long that read is remembered. */
export function wooShopSources(
  port: WooGetPort,
  catalogue: QuoteDeps['catalogue'],
  coupons: (port: WooGetPort, maps: () => Promise<WooIdMaps>) => QuoteDeps['coupons'],
  given: Pick<LiveQuoteSeams, 'rows' | 'roles'> = {},
): CartShopSources {
  const maps = async () => {
    const answer = await catalogue()
    if (!answer.ok) throw new Error(`woo_catalogue_${answer.code}`)
    return answer.value.maps
  }
  return { catalogue, rules: wooRulesSource({ maps, rows: given.rows }), coupons: coupons(port, maps), roles: given.roles ?? wooRolesSource(), balances: wooBalanceProvider(port) }
}

/**
 * The shop's coupons for a comparison: unlike `wooCouponsSource`, which answers 'unsupported' then (and a run would judge that a failure), a
 * read of the coupons or of the catalogue that fails THROWS. A coupon the engine cannot price is still 'unsupported'.
 */
export function liveCouponsSource(port: WooGetPort, maps: () => Promise<CouponIdMaps>, read: typeof readWooCoupons = readWooCoupons): QuoteDeps['coupons'] {
  return async (codes) => {
    const answer = await read(port, codes)
    if (!answer.ok) throw new Error('woo_coupons_unreadable')
    return couponFactsOf(codes, answer.value, await maps())
  }
}

/** A duty or EU fee setting that is not stored, or cannot be used. `setting` is its name; its value is never repeated. */
export class LiveSettingMissing extends Error {
  override readonly name = 'LiveSettingMissing'
  constructor(readonly setting: string) {
    super(`${setting} is not stored, or cannot be used`)
  }
}

const FEE_SETTING_KEYS = [...Object.values(CART_DUTY_SETTINGS), CART_EU_FEE_SETTINGS_KEY]

async function storedRows(): Promise<Map<string, string>> {
  const rows = await db.setting.findMany({ where: { key: { in: FEE_SETTING_KEYS } }, select: { key: true, value: true } })
  return new Map(rows.map((row) => [row.key, row.value]))
}

/** The stored settings the duty and EU fee steps take. Every one needs its row; throws `LiveSettingMissing` with the first that fails. */
export async function readLiveFeeSettings(stored: () => Promise<ReadonlyMap<string, string>> = storedRows): Promise<{ dutyConfig: DutyConfigFact; euFeeConfig: EuFeeConfigFact }> {
  const rows = await stored()
  const absent = FEE_SETTING_KEYS.find((key) => !rows.has(key))
  if (absent) throw new LiveSettingMissing(absent)
  const include = rows.get(CART_DUTY_SETTINGS.includeHandling)
  if (include !== 'true' && include !== 'false') throw new LiveSettingMissing(CART_DUTY_SETTINGS.includeHandling)
  const preferential = rows.get(CART_DUTY_SETTINGS.preferentialRates)
  if (preferential !== 'true' && preferential !== 'false') throw new LiveSettingMissing(CART_DUTY_SETTINGS.preferentialRates)
  const dutyConfig = await readDutyConfig(async (key) => rows.get(key) ?? null).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : ''
    throw new LiveSettingMissing(message.startsWith(CART_DUTY_SETTINGS.transportMode) ? CART_DUTY_SETTINGS.transportMode : CART_DUTY_SETTINGS.ddpCountries)
  })
  const euFee = await readStoredEuFeeSettings(async (key) => rows.get(key) ?? null)
  if (euFee.state !== 'stored') throw new LiveSettingMissing(CART_EU_FEE_SETTINGS_KEY)
  return { dutyConfig, euFeeConfig: euFee.value }
}

export type LiveQuoteSeams = {
  shop?: () => CartShopSources
  shipping?: typeof calcuratesShippingProvider
  duty?: typeof dutifyDutyProvider
  stored?: () => Promise<ReadonlyMap<string, string>>
  /** The catalogue read behind the shop's sources; not used with `shop`. */
  catalogue?: QuoteDeps['catalogue']
  /** The discount rule rows behind the rules, and the roles source; not used with `shop`. */
  rows?: Parameters<typeof wooRulesSource>[0]['rows']
  roles?: QuoteDeps['roles']
  businessIds?: QuoteDeps['businessIds']
}

/** One catalogue read shared while it is good: a refused or thrown one is asked again, so that it does not fail every later quote. */
function connectedShop({ catalogue: read = wooCatalogueSource(), rows, roles }: LiveQuoteSeams): CartShopSources {
  const port = createStoredWooPort()
  let shared: ReturnType<typeof read> | undefined
  const catalogue = () => {
    if (shared) return shared
    const asked = read()
    shared = asked
    const forget = () => { if (shared === asked) shared = undefined }
    asked.then((answer) => { if (!answer.ok) forget() }, forget)
    return asked
  }
  return wooShopSources(port, catalogue, liveCouponsSource, { rows, roles })
}

/**
 * The sources of a comparison run, or behind those of the shop's baskets (`shopQuoteDeps`). `useDailyBudget`: true for the comparison run. Business identifiers are asked of VIES and
 * EOS (providers/business-ids.ts).
 */
export async function liveQuoteDeps(options: { useDailyBudget: boolean }, seams: LiveQuoteSeams = {}): Promise<QuoteDeps> {
  const { dutyConfig, euFeeConfig } = await readLiveFeeSettings(seams.stored)
  return {
    db,
    ...(seams.shop ? seams.shop() : connectedShop(seams)),
    shipping: (seams.shipping ?? calcuratesShippingProvider)(options),
    duty: (seams.duty ?? dutifyDutyProvider)(options),
    businessIds: seams.businessIds ?? liveBusinessIdValidator(),
    dutyConfig: async () => dutyConfig,
    euFeeConfig: async () => euFeeConfig,
  }
}
