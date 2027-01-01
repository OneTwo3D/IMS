import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// "Add Product" on the product list opens the product form with the price permission of the person.

// The dialog is opened by a click, which a static render cannot make: its state starts open.
const { useState } = React
mock.module('react', { defaultExport: React, namedExports: { ...React, useState: (initial: unknown) => useState(initial === false ? true : initial) } })
mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh() {}, push() {} }) } })
mock.module('next/link', { defaultExport: ({ children, href }: { children?: React.ReactNode; href: string }) => React.createElement('a', { href }, children) })
mock.module('@/app/actions/products', { namedExports: { createProduct: async () => ({}) } })
mock.module('@/app/actions/import', { namedExports: { importProductsCsv: async () => ({}) } })
mock.module('@/components/inventory/csv-import-button', { namedExports: { CsvImportButton: () => null } })
mock.module('@/components/inventory/product-form', {
  namedExports: { ProductForm: ({ canEditPrices }: { canEditPrices?: boolean }) => React.createElement('p', null, `prices:${String(canEditPrices)}`) },
})

test('the form for a new product gets the price permission', async () => {
  const { InventoryHeader } = await import('@/app/(dashboard)/inventory/inventory-header')
  for (const canEditPrices of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(InventoryHeader, {
      total: 0, variableProducts: [], stockUnitOptions: [], productCategories: [], supplierOptions: [], hsReviewCount: null, canEditPrices, listParams: {},
    }))
    assert.ok(html.includes(`prices:${canEditPrices}`), html)
  }
})
