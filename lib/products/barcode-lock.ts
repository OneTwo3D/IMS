import type { Prisma } from '@/app/generated/prisma/client'
import { PRODUCT_BARCODE_LOCK_NAMESPACE } from '@/lib/db/advisory-locks'
import { barcodeVariants } from '@/lib/products/scan-code'

/**
 * EVERY writer of `Product.barcode` goes through here. The unique index treats a UPC-A code and its leading-zero EAN-13 spelling
 * as two values, so a writer takes a lock shared by both spellings and then refuses a code whose other spelling another product
 * holds. (The same spelling twice is left to the unique index and each writer's own check.)
 *
 * LOCK ORDER: after the component-graph, WooCommerce settings and per-SKU locks, and BEFORE the transaction writes any product
 * row. A writer of several codes passes them all in one call, so that they are taken in one order.
 */

/** The spelling both forms of one code are locked and compared under. */
export function barcodeLockKey(code: string): string {
  return barcodeVariants(code).slice().sort()[0]
}

export async function lockProductBarcodes(
  tx: Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>,
  codes: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  const keys = [...new Set(codes.filter((code): code is string => Boolean(code)).map(barcodeLockKey))]
  if (keys.length === 0) return
  if (keys.length > 1) {
    // Ascending by lock id, one statement at a time: that order is what keeps two multi-code writers free of deadlock.
    const rows = await tx.$queryRaw<Array<{ key: string }>>`
      SELECT k AS key FROM unnest(${keys}::text[]) AS t(k) ORDER BY hashtext(k), k`
    keys.splice(0, keys.length, ...rows.map((row) => row.key))
  }
  for (const key of keys) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PRODUCT_BARCODE_LOCK_NAMESPACE}::int4, hashtext(${key})::int4)`
  }
}

export type BarcodeTwin = { id: string; sku: string; barcode: string }

/** Another product holding the OTHER spelling of `code`, or null. Call under `lockProductBarcodes`. */
export async function findBarcodeTwin(
  tx: Pick<Prisma.TransactionClient, 'product'>,
  code: string,
  productId: string | null,
): Promise<BarcodeTwin | null> {
  const [, twin] = barcodeVariants(code)
  if (!twin) return null
  const owner = await tx.product.findFirst({
    where: { barcode: twin, ...(productId ? { id: { not: productId } } : {}) },
    select: { id: true, sku: true },
  })
  return owner ? { ...owner, barcode: twin } : null
}

export function barcodeTwinMessage(code: string, twin: BarcodeTwin): string {
  return `barcode ${code} is the same barcode as ${twin.barcode}, which ${twin.sku} already has`
}

/** Thrown inside a write transaction so that nothing of it commits. */
export class ProductBarcodeTwinError extends Error {
  constructor(code: string, twin: BarcodeTwin) {
    super(barcodeTwinMessage(code, twin))
    this.name = 'ProductBarcodeTwinError'
  }
}
