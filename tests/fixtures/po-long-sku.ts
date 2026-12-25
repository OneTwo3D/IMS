import type { PurchaseOrderDocument } from '../../lib/purchase-order-pdf.ts'
import type { Branding } from '../../lib/pdf.ts'

/** Real-world SKU shapes (up to ~25 chars) that used to wrap mid-value and clip on the PO PDF. */
export const LONG_SKUS = [
  { sku: '64F39F2A19B65_Black_XL', supplierSku: 'SUP-64F39F2A19B65-BLK-XL' },
  { sku: '22771122402-01', supplierSku: '22771122402-01-EU-STD' },
  { sku: 'AV261-1-01', supplierSku: 'AV261-1-01' },
  { sku: 'VORON-DINRAIL-350-NAT-HW', supplierSku: 'ABCDEFGHIJKLMNOPQRSTUVWXY' },
]

export const BRANDING_FIXTURE = {
  companyName: 'Acme Ltd', legalName: 'Acme Ltd', vatNumber: '', companyNumber: '', address: '1 High St\nLondon', phone: '', email: '', website: '',
  salesEmail: '', purchasesEmail: '', supportEmail: '', logoUrl: null, documentLogoUrl: null, primaryColor: '#1a1a2e', accentColor: '#0f4c81',
} as Branding

export const PO_FIXTURE: PurchaseOrderDocument = {
  reference: 'PO-LONGSKU', currency: 'GBP', currencySymbol: '£', currencySymbolPosition: 'before' as PurchaseOrderDocument['currencySymbolPosition'],
  createdAt: new Date('2026-12-18T10:00:00Z'), expectedDelivery: null, notes: null, supplierRef: null,
  supplier: { name: 'Supplier Co', contactName: null, email: null, address: '2 Low Rd\nLeeds', accountNumber: null, vatNumber: null, paymentTermsDays: null },
  shipTo: null,
  lines: LONG_SKUS.map((s, i) => ({
    sku: s.sku, supplierSku: s.supplierSku, barcode: `50123456789${i}0`, mpn: null,
    name: 'Voron 2.4/Trident DIN Rails - Cerakote coated - Natural, 350mm length, full hardware set',
    qty: 10 + i, purchaseUnitQty: null, purchaseUnitAbbreviation: null, stockUnitName: null,
    unitCost: 1.25, discountAmount: 0, total: (10 + i) * 1.25,
  })),
  totals: { subtotal: 55, lineDiscounts: 0, orderDiscount: 0, tax: 11, taxLabel: 'VAT', additionalCosts: 0, total: 66 },
}
