import { db } from '@/lib/db'

/**
 * What a barcode scanner reads, turned into a product. Lookup order is barcode, then SKU, then MPN, and the first kind that
 * matches anything wins. A 12-digit UPC-A code and the same code as a 13-digit EAN-13 with a leading zero are one barcode.
 */

/** The scanned text without the control characters and surrounding space a scanner adds. */
export function normaliseScan(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
}

/** The code itself first, then its UPC-A / EAN-13 twin when it has one. */
export function barcodeVariants(code: string): string[] {
  if (/^\d{12}$/.test(code)) return [code, `0${code}`]
  if (/^0\d{12}$/.test(code)) return [code, code.slice(1)]
  return [code]
}

/** Whether a numeric 8/12/13/14-digit code carries the right GTIN check digit; `not-gtin` for anything else. */
export function gtinCheck(code: string): 'valid' | 'invalid' | 'not-gtin' {
  if (!/^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(code)) return 'not-gtin'
  const digits = [...code].map(Number)
  const check = digits.pop()!
  const sum = digits.reverse().reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 3 : 1), 0)
  return (10 - (sum % 10)) % 10 === check ? 'valid' : 'invalid'
}

export type ScanMatch = { matchedBy: 'barcode' | 'sku' | 'mpn' | null; productIds: string[] }

/** Unarchived products matching a scan. SKU and MPN ignore case; they are compared with `lower()`, so `%` and `_` stay literal. */
export async function findProductsByScan(raw: string): Promise<ScanMatch> {
  const code = normaliseScan(raw)
  if (!code) return { matchedBy: null, productIds: [] }

  const byBarcode = await db.product.findMany({
    where: { barcode: { in: barcodeVariants(code) }, lifecycleStatus: { not: 'ARCHIVED' } },
    select: { id: true },
    orderBy: { sku: 'asc' },
  })
  if (byBarcode.length > 0) return { matchedBy: 'barcode', productIds: byBarcode.map((p) => p.id) }

  const bySku = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM products WHERE lower(sku) = lower(${code}) AND "lifecycleStatus" <> 'ARCHIVED' ORDER BY sku`
  if (bySku.length > 0) return { matchedBy: 'sku', productIds: bySku.map((p) => p.id) }

  const byMpn = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM products WHERE lower(mpn) = lower(${code}) AND "lifecycleStatus" <> 'ARCHIVED' ORDER BY sku`
  if (byMpn.length > 0) return { matchedBy: 'mpn', productIds: byMpn.map((p) => p.id) }

  return { matchedBy: null, productIds: [] }
}
