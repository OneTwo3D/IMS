import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { getSettingValue } from '@/lib/settings-store'
import { PRODUCT_EDITOR_SWITCH_KEY } from '../settings'

/** The settings of machine translation (docs/product-master.md). The switches and plain values are registered in lib/domain/settings/system-switches.ts; literals there, held equal by a test. */
export const TRANSLATION_SWITCH_KEY = 'product_translation_enabled'
export const TRANSLATION_MODEL_KEY = 'product_translation_model'
export const TRANSLATION_INPUT_PRICE_KEY = 'product_translation_input_usd_per_mtok'
export const TRANSLATION_OUTPUT_PRICE_KEY = 'product_translation_output_usd_per_mtok'
export const TRANSLATION_BUDGET_KEY = 'product_translation_daily_budget_usd'
/** Encrypted (SENSITIVE_SETTING_KEYS); set with `npm run cart:secret:set`. */
export const TRANSLATION_API_KEY_KEY = 'product_translation_api_key'
export const DEFAULT_DAILY_BUDGET_USD = '3'

/** Both switches on: the product editor's and translation's. */
export async function translationSwitchesOn(client: Pick<Prisma.TransactionClient, 'setting'>): Promise<boolean> {
  const rows = await client.setting.findMany({ where: { key: { in: [PRODUCT_EDITOR_SWITCH_KEY, TRANSLATION_SWITCH_KEY] } }, select: { value: true } })
  return rows.filter((row) => row.value === 'true').length === 2
}

/** Dollars as written: up to six whole digits and six decimals. */
const AMOUNT = /^\d{1,6}(?:\.\d{1,6})?$/

export type TranslationConfig = {
  apiKey: string
  model: string
  /** US dollars per million tokens, above zero. No default: a price cannot be known without the model. */
  inputUsdPerMtok: string
  outputUsdPerMtok: string
  /** US dollars a UTC day; the default only where none is stored. "0" where the stored value says nothing: nothing is then sent. */
  budgetUsd: string
}

/** What is stored, or the names of what is missing. `unreadable`: reading it failed, which says nothing about what is stored; nothing may be sent then. */
export async function getTranslationConfig(): Promise<{ ok: true; config: TranslationConfig } | { ok: false; missing: string[]; unreadable?: true }> {
  const unread: string[] = []
  const read = async (key: string) => {
    try {
      return ((await getSettingValue(key)) ?? '').trim()
    } catch {
      // A failed read is not a missing value: where the row cannot be read either, that is what is said. Nothing of the error is kept, as it could hold the value.
      try {
        await db.setting.findUnique({ where: { key }, select: { key: true } })
      } catch {
        unread.push(key)
      }
      return '' // A value that cannot be decrypted is no value.
    }
  }
  const [apiKey, model, input, output] = await Promise.all(
    [TRANSLATION_API_KEY_KEY, TRANSLATION_MODEL_KEY, TRANSLATION_INPUT_PRICE_KEY, TRANSLATION_OUTPUT_PRICE_KEY].map(read),
  )
  if (unread.length > 0) return { ok: false, missing: unread, unreadable: true }
  const price = (value: string) => AMOUNT.test(value) && Number(value) > 0
  const missing = [
    !apiKey && TRANSLATION_API_KEY_KEY, !model && TRANSLATION_MODEL_KEY, !price(input!) && TRANSLATION_INPUT_PRICE_KEY, !price(output!) && TRANSLATION_OUTPUT_PRICE_KEY,
  ].filter((key): key is string => Boolean(key))
  if (missing.length > 0) return { ok: false, missing }
  let budgetUsd = '0'
  try {
    const stored = await getSettingValue(TRANSLATION_BUDGET_KEY)
    if (stored === null) budgetUsd = DEFAULT_DAILY_BUDGET_USD
    else if (AMOUNT.test(stored.trim())) budgetUsd = stored.trim()
  } catch {
    return { ok: false, missing: [TRANSLATION_BUDGET_KEY], unreadable: true }
  }
  return { ok: true, config: { apiKey: apiKey!, model: model!, inputUsdPerMtok: input!, outputUsdPerMtok: output!, budgetUsd } }
}
