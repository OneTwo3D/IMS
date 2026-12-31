import type { ReactNode } from 'react'

import type { ProductData, ProductEditor } from '@/lib/domain/product-master/editor'

const STATUS = { DRAFT: 'Draft', ACTIVE: 'Active', EOL: 'End of life', ARCHIVED: 'Archived', COMPONENT: 'Component' } as const
const TYPE: Record<string, string> = { SIMPLE: 'Simple', VARIABLE: 'Variable', VARIANT: 'Variant', KIT: 'Kit / Bundle', BOM: 'Bill of Materials', NON_INVENTORY: 'Non-Inventory' }
const TAX = { STANDARD: 'Standard', REDUCED: 'Reduced', SECOND_REDUCED: 'Second reduced', ZERO: 'Zero', EXEMPT: 'Exempt' } as const

function Table({ caption, head, rows }: { caption: string; head: string[]; rows: ReactNode[][] }) {
  return (
    <div>
      <table className="w-full text-sm">
        <caption className="text-left font-medium">{caption}</caption>
        <thead><tr>{head.map((each) => <th key={each} scope="col" className="pr-3 text-left text-xs font-normal text-muted-foreground">{each}</th>)}</tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, at) => <td key={at} className="border-t py-1 pr-3 [overflow-wrap:anywhere]">{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>
  )
}

/** What the Product tab holds, to look at. No cost price: this tab is about what customers see. */
export function FromProductPanel({ product, data, currency }: { product: ProductEditor['product']; data: ProductData; currency: string }) {
  const basis = (taxInclusive: boolean) => (taxInclusive ? 'inc VAT' : 'ex VAT')
  const vat = basis(data.taxInclusive)
  const none = 'None'
  /** Each variant has its own VAT basis, said beside each price. */
  const price = (value: string | null, taxInclusive: boolean) => (value === null ? none : `${value} ${basis(taxInclusive)}`)
  const size = [data.widthCm, data.heightCm, data.depthCm]
  const facts: [string, string][] = [
    ['Status', STATUS[data.status]],
    ['Type', TYPE[product.type] ?? product.type],
    ['SKU', product.sku],
    [`Regular price (${currency}, ${vat})`, data.salesPrice ?? none],
    [`Sale price (${currency}, ${vat})`, data.salePrice ?? none],
    ['Tax category', TAX[data.taxCategory]],
    ['Barcode / EAN', data.barcode ?? none],
    ['MPN', data.mpn ?? none],
    ['Weight', data.weight === null ? none : `${data.weight} kg`],
    ['Size (W × H × D)', size.every((each) => each === null) ? none : `${size.map((each) => each ?? '?').join(' × ')} cm`],
    ['HS code', data.hsCode ?? none],
    ['Country of origin', data.countryOfOrigin ?? none],
    ['Customs description', data.customsDescription ?? none],
    ['When out of stock', data.oversellAllowed ? 'Orders allowed' : 'No orders'],
    ['Webshop pre-order', data.webshopPreorder ? 'Yes' : 'No'],
  ]
  return (
    <div className="space-y-4">
      <dl className="grid gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="text-sm font-medium break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {data.variants.length > 0 ? (
        <Table caption="Variants" head={['SKU', 'Name', 'Status', `Price (${currency})`, `Sale price (${currency})`, 'Barcode']}
          rows={data.variants.map((variant) => [<a key="sku" className="underline" href={`/inventory/${variant.id}/editor`}>{variant.sku}</a>, variant.name, variant.blockedByOwnStatus ? `${STATUS[variant.status]} (own status: ${STATUS[variant.blockedByOwnStatus]})` : STATUS[variant.status], price(variant.salesPrice, variant.taxInclusive), price(variant.salePrice, variant.taxInclusive), variant.barcode ?? none])} />
      ) : null}
      {data.components.length > 0 ? (
        <Table caption="Components" head={['SKU', 'Name', 'Quantity']} rows={data.components.map((component) => [<a key="sku" className="underline" href={`/inventory/${component.id}`}>{component.sku}</a>, component.name, component.qty])} />
      ) : null}
      <p className="text-sm text-muted-foreground">
        To look at only. These stay in the Product tab. <a className="underline" href={`/inventory/${product.id}`}>Change in the Product tab</a>
      </p>
    </div>
  )
}
