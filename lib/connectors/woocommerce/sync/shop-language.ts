/**
 * The language of a translated shop (Polylang). The IMS takes its category names, and new products, from ONE
 * language of the shop: the source language. Its terms are the IMS categories; a term of another language is an
 * attachment of its source-language term.
 *
 * WooCommerce's REST API says `lang` ("en") and `translations` ({"en": 1, "de": 2}) on such objects. A shop
 * without Polylang says neither, and nothing here changes anything for it.
 */

import { getSettingValue } from '@/lib/settings-store'

/** The setting naming the source language, where it is not the default below. A two-letter language code as the shop uses it. */
export const WC_SOURCE_LANGUAGE_SETTING_KEY = 'wc_source_language'
export const DEFAULT_WC_SOURCE_LANGUAGE = 'en'

export async function getWcSourceLanguage(): Promise<string> {
  return readWcLanguage(await getSettingValue(WC_SOURCE_LANGUAGE_SETTING_KEY)) ?? DEFAULT_WC_SOURCE_LANGUAGE
}

/** The `lang` of a shop object, or null when it has none. */
export function readWcLanguage(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const lang = value.trim().toLowerCase()
  return lang === '' ? null : lang
}

/** `translations` as language to id. Anything else (missing, empty, an array, a bad id) holds no translation. */
export function readWcTranslations(value: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const lang = readWcLanguage(key)
    const id = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : null
    if (lang && id !== null && Number.isSafeInteger(id) && id > 0) out[lang] = id
  }
  return out
}
