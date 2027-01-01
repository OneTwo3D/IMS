import { cleanShopName } from '@/lib/products/shop-name'

type WcLabelAttribute = { name?: unknown; slug?: unknown; options?: unknown; option?: unknown }

function attributeKey(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase().replace(/^pa_/, '').replace(/[-_\s]+/g, '') : ''
}

function firstValue(attributes: WcLabelAttribute[], key: string): string | null {
  const attribute = attributes.find((a) => attributeKey(a?.slug) === key)
    ?? attributes.find((a) => !a?.slug && attributeKey(a?.name) === key)
  if (!attribute) return null
  // A product attribute carries `options` (array); a variation attribute carries `option` (singular).
  for (const candidate of [...(Array.isArray(attribute.options) ? attribute.options : []), attribute.option]) {
    const value = typeof candidate === 'string' ? cleanShopName(candidate) : ''
    if (value) return value
  }
  return null
}

/**
 * The manufacturer attributes (`pa_manufacturer`, `pa_manufacturer-city`) of a shop product or variation, as the columns to write.
 * An attribute the answer does not carry is written as null only when the answer was complete, i.e. it has an attribute list;
 * without one nothing is returned and the stored values stay. Read only: IMS never writes these to the shop.
 */
export function readWcLabelFields(attributes: unknown): { manufacturer?: string | null; manufacturerCity?: string | null } {
  if (!Array.isArray(attributes)) return {}
  return {
    manufacturer: firstValue(attributes, 'manufacturer'),
    manufacturerCity: firstValue(attributes, 'manufacturercity'),
  }
}
