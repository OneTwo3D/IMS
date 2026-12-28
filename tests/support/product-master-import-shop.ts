import { fixtureProductMasterTransport, productMasterReadPort, type ProductMasterFixtures, type ProductMasterRoute, type ProductMasterTransport } from '@/lib/domain/product-master/import/read'

/** A shop held in memory, in the helper plugin's own shapes, for the tests of the product import. Every text is made up. */
export type Lang = 'en' | 'de' | 'fr' | 'es'
export const LANGS: readonly Lang[] = ['en', 'de', 'fr', 'es']

export const NO_SEO = { title: null, description: null, focus_keyphrase: null, noindex: false, canonical: null }

export function fixtureShop(firstId = 1000) {
  let serial = firstId
  const nextId = () => String((serial += 1))
  const shop: ProductMasterFixtures = { groups: [], products: {}, terms: [], attributes: [], shortcodes: ['video', 'embed', 'gallery'] }
  type Raw = Record<string, unknown>
  const raw = (id: string) => shop.products[id] as Raw

  const product = (over: Raw = {}): string => {
    const id = nextId()
    shop.products[id] = {
      id, locale: 'en', type: 'simple', parent_id: null, status: 'publish', password_protected: false, visibility: 'visible', menu_order: 0, sku: null, gtin: null, name: `Product ${id}`, slug: `product-${id}`,
      short_description: '', description: '', images: [], category_ids: [], primary_category_id: null, brand_ids: [], primary_brand_id: null, tag_ids: [],
      attributes: [], variation_values: [], variation_ids: [], swatches: null, seo: { ...NO_SEO }, machine: null, modified_gmt: null, ...over,
    }
    return id
  }
  /** A translation group: the English product and one copy per language given. `each` says what differs in a language. */
  const family = (base: Raw, languages: readonly Lang[] = LANGS, each: (locale: Lang) => Raw = () => ({})): Partial<Record<Lang, string>> => {
    const ids: Partial<Record<Lang, string>> = {}
    for (const locale of languages) {
      ids[locale] = product({
        ...base,
        locale,
        name: `${base.name ?? base.sku} ${locale}`,
        slug: `${String(base.sku).toLowerCase()}-${locale}`,
        ...(locale === 'en' ? {} : { machine: { untouched: true, source_current: true } }),
        ...each(locale),
      })
    }
    shop.groups.push({ members: languages.map((locale) => ({ id: ids[locale]!, locale })) })
    return ids
  }
  /** Variations of a product of one language, in the order given. */
  const variations = (parent: string, list: readonly Raw[]): string[] => {
    const ids = list.map((over) => product({ type: 'variation', parent_id: parent, locale: null, ...over }))
    raw(parent).type = 'variable'
    raw(parent).variation_ids = ids
    return ids
  }
  /** A term in one or several languages: one translation group. */
  const term = (taxonomy: string, names: Partial<Record<Lang, string>>, over: Raw = {}): Partial<Record<Lang, string>> => {
    const group = nextId()
    const ids: Partial<Record<Lang, string>> = {}
    for (const locale of LANGS) {
      const name = names[locale]
      if (name === undefined) continue
      const id = nextId()
      ids[locale] = id
      shop.terms.push({
        id, taxonomy, locale, group, parent_id: null, slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `term-${id}`}${locale === 'en' ? '' : `-${locale}`}`,
        name, description: '', order: null, swatch: null, seo: { ...NO_SEO }, ...over,
      })
    }
    return ids
  }
  const attribute = (taxonomy: string, label: string) => { shop.attributes.push({ taxonomy, label, type: 'select', order_by: 'menu_order' }) }
  /** The attribute entry of a product: a shop attribute by its term ids, or its own by its values. */
  const uses = (key: string, values: string[], variation = false, position = 0) =>
    key.startsWith('pa_')
      ? { key, taxonomy: key, name: key, term_ids: values, values: [], position, visible: true, variation }
      : { key: key.toLowerCase().replaceAll(' ', '-'), taxonomy: null, name: key, term_ids: [], values, position, visible: true, variation }

  /** What the port asked for, in order. */
  const asked: ProductMasterRoute[] = []
  const transport = (change?: (route: ProductMasterRoute, answer: Awaited<ReturnType<ProductMasterTransport>>) => Awaited<ReturnType<ProductMasterTransport>>): ProductMasterTransport => {
    const real = fixtureProductMasterTransport(shop)
    return async (route) => {
      asked.push(route)
      const answer = await real(route)
      return change ? change(route, answer) : answer
    }
  }
  const port = (change?: Parameters<typeof transport>[0]) => productMasterReadPort(transport(change))

  return { shop, nextId, raw, product, family, variations, term, attribute, uses, asked, transport, port }
}
