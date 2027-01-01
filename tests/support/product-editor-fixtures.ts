import type { ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { EditorCopy, ProductData, ProductEditor, ReadOnly } from '@/lib/domain/product-master/editor'
import { PRODUCT_MASTER_GROUPS, type ProductMasterGroup, type ProductMasterMap } from '@/lib/domain/product-master/groups'

/** What the product editor's screen is given, for tests of it. `masters` names the groups the IMS masters. */

export function copy(locale: ShopLocale, over: Partial<EditorCopy> = {}): EditorCopy {
  return {
    productId: 'p1', locale, name: `Name ${locale}`, slug: `name-${locale}`, shortDescription: null, description: null, specs: [],
    seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null },
    state: 'DRAFT', origin: 'person', stale: false, lockedByPerson: false, version: 1, sourceHash: null, currentSourceHash: null, findings: [],
    temporarySlug: false, lock: null, touchedHere: false, changedSourceFields: [], proposedTexts: 0, ...over,
  }
}

type Over = Partial<Omit<ProductEditor, 'masters' | 'copies'>> & { masters?: ProductMasterGroup[]; copies?: Partial<ProductEditor['copies']> }

export function editor(over: Over = {}): ProductEditor {
  const { masters: ims = [...PRODUCT_MASTER_GROUPS], copies, ...rest } = over
  const masters = Object.fromEntries(PRODUCT_MASTER_GROUPS.map((group) => [group, ims.includes(group) ? 'ims' : 'woo'])) as ProductMasterMap
  const none: ReadOnly = { fields: [], groups: [], note: null }
  return {
    product: { id: 'p1', sku: 'SKU-1', name: 'A nozzle', type: 'SIMPLE', parentId: null, catalogueVisible: true },
    shopHost: 'shop.example',
    data: productData(),
    masters,
    notMastered: PRODUCT_MASTER_GROUPS.filter((group) => masters[group] === 'woo'),
    readOnly: { en: none, de: none, fr: none, es: none },
    copies: { en: null, de: null, fr: null, es: null, ...copies },
    publication: null,
    changesWaiting: null,
    notShown: [],
    notSold: null,
    component: false,
    hidden: null,
    discontinued: { rule: null, successorProductId: null },
    successor: null,
    media: { version: 0, items: [] },
    ...rest,
  }
}

export function productData(over: Partial<ProductData> = {}): ProductData {
  return {
    status: 'ACTIVE', salesPrice: null, salePrice: null, taxInclusive: false, taxCategory: 'STANDARD', barcode: null, mpn: null, weight: null, widthCm: null, heightCm: null, depthCm: null,
    hsCode: null, countryOfOrigin: null, customsDescription: null, oversellAllowed: false, webshopPreorder: false, variants: [], components: [], ...over,
  }
}
