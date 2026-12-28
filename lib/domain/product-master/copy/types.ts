/** The shop's languages. English is the source the others are translated from. */
export const SHOP_LOCALES = ['en', 'de', 'fr', 'es'] as const
export type ShopLocale = (typeof SHOP_LOCALES)[number]
export const SOURCE_LOCALE: ShopLocale = 'en'
