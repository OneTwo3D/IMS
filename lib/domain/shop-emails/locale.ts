/**
 * LANGUAGE, WORDS AND FIGURES of what a customer reads from IMS (emails here, PDFs in ../customer-documents). Pure: no database, no settings, no clock.
 *
 * The language is passed in by the caller (the order's own: `SalesOrder.language`, NULL = English); one this module does not speak reads as English.
 * A missing message key or placeholder value THROWS: a customer never receives a raw key or a sentence with a hole in it.
 */
import { Prisma } from '@/app/generated/prisma/client'
import { currencyMinorUnits, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { readShopOrderLanguage } from '@/lib/domain/sales/line-wording'
import de from './messages/de.json'
import en from './messages/en.json'
import es from './messages/es.json'
import fr from './messages/fr.json'

export const SHOP_LANGUAGES = ['en', 'de', 'fr', 'es'] as const
export type ShopLanguage = (typeof SHOP_LANGUAGES)[number]

export type MessageKey = keyof typeof en

export const SHOP_MESSAGES: Readonly<Record<ShopLanguage, Readonly<Record<string, string>>>> = { en, de, fr, es }

export function resolveShopLanguage(language: string | null | undefined): ShopLanguage {
  const code = readShopOrderLanguage(language)
  return (SHOP_LANGUAGES as readonly string[]).includes(code ?? '') ? (code as ShopLanguage) : 'en'
}

export type Translate = (key: MessageKey, values?: Readonly<Record<string, string>>) => string

export function translator(language: ShopLanguage): Translate {
  const table = SHOP_MESSAGES[language]
  return (key, values = {}) => {
    const message = Object.hasOwn(table, key) ? table[key] : undefined
    if (message === undefined) throw new Error(`Missing message "${key}" for language "${language}"`)
    return message.replace(/\{(\w+)\}/g, (_match, name: string) => {
      if (!Object.hasOwn(values, name)) throw new Error(`Missing value "${name}" for message "${key}" (${language})`)
      return values[name]
    })
  }
}

// ---------------------------------------------------------------------------
// Figures. Written out here rather than left to the runtime's locale data, so the same figure prints the same on every server, and from the
// Decimal's own digits, so no amount passes through a float.
// ---------------------------------------------------------------------------

const NBSP = '\u00a0'

const NUMBER_STYLE: Readonly<Record<ShopLanguage, { group: string; decimal: string; percentSpace: string }>> = {
  en: { group: ',', decimal: '.', percentSpace: '' },
  de: { group: '.', decimal: ',', percentSpace: NBSP },
  fr: { group: NBSP, decimal: ',', percentSpace: NBSP },
  es: { group: '.', decimal: ',', percentSpace: NBSP },
}

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = { GBP: '£', EUR: '€', USD: '$' }
/** £ and $ lead the figure in every language (the owner's rule). The euro and every currency code stand where the language writes them. */
const ALWAYS_LEADING: ReadonlySet<string> = new Set(['GBP', 'USD'])

/** "1234567.5" (a plain unsigned decimal) with the language's separators. */
function localDigits(plain: string, language: ShopLanguage): string {
  const style = NUMBER_STYLE[language]
  const [integer, fraction] = plain.split('.')
  const grouped = integer.replace(/\B(?=(\d{3})+$)/g, style.group)
  return fraction ? `${grouped}${style.decimal}${fraction}` : grouped
}

/**
 * An amount of money for a customer. English puts the mark first ("€1,250.50", "EUR 1,250.50"), the other languages put it behind with a no-break
 * space ("1.250,50 €", "1.250,50 EUR"); £ and $ always lead ("£1.250,50"). A minus is first of all. Always the currency's own number of
 * decimals, rounded half up. `euroAsCode` prints EUR for €: the customer documents, which are cross-border and in several currencies.
 */
export function formatMoneyIn(amount: DecimalInput, currency: string, language: ShopLanguage, { euroAsCode = false }: { euroAsCode?: boolean } = {}): string {
  const code = currency.trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(code)) throw new Error(`Not a currency code: ${JSON.stringify(currency)}`)
  const value = toDecimal(amount).toDecimalPlaces(currencyMinorUnits(code), Prisma.Decimal.ROUND_HALF_UP)
  const digits = localDigits(value.abs().toFixed(currencyMinorUnits(code)), language)
  const sign = value.isNegative() && !value.isZero() ? '-' : ''
  const symbol = code === 'EUR' && euroAsCode ? undefined : CURRENCY_SYMBOLS[code]
  if (language !== 'en' && !ALWAYS_LEADING.has(code)) return `${sign}${digits}${NBSP}${symbol ?? code}`
  return `${sign}${symbol ?? `${code}${NBSP}`}${digits}`
}

/** A quantity or a rate of exchange: as many decimals as it has, with the language's separators. */
export function formatNumberIn(value: DecimalInput, language: ShopLanguage): string {
  const decimal = toDecimal(value)
  return `${decimal.isNegative() && !decimal.isZero() ? '-' : ''}${localDigits(decimal.abs().toFixed(), language)}`
}

/** A VAT rate stored as a fraction ("0.2") as the language writes a percentage. */
export function formatRateIn(rate: DecimalInput, language: ShopLanguage): string {
  return `${formatNumberIn(toDecimal(rate).mul(100), language)}${NUMBER_STYLE[language].percentSpace}%`
}

const DATE_LOCALES: Readonly<Record<ShopLanguage, string>> = { en: 'en-GB', de: 'de-DE', fr: 'fr-FR', es: 'es-ES' }

/** A calendar day ("2026-12-31"; the caller has already chosen the time zone) written out: "31 December 2026", "31. Dezember 2026". */
export function formatDayIn(day: string, language: ShopLanguage): string {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(`${day}T00:00:00Z`) : null
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) throw new Error(`Not a calendar day (YYYY-MM-DD): ${JSON.stringify(day)}`)
  const written = new Intl.DateTimeFormat(DATE_LOCALES[language], { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date)
  // French writes the first of a month as an ordinal.
  return language === 'fr' && day.endsWith('-01') ? written.replace(/^1(?=\s)/, '1er') : written
}

/** A country's name in the reader's language, from its ISO code; anything else is printed as given. */
export function countryNameIn(country: string, language: ShopLanguage): string {
  const code = country.trim().toUpperCase()
  if (!/^[A-Z]{2}$/.test(code)) return country.trim()
  return new Intl.DisplayNames([DATE_LOCALES[language]], { type: 'region' }).of(code) ?? code
}
