/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import { randomBytes, randomUUID } from 'node:crypto'
import { config } from 'dotenv'

/**
 * Fixtures for the scanner API's database tests. NOT a test file: import it after the module mocks. The application is only
 * reached through dynamic `import()`, so nothing opens the pool before the environment is loaded.
 */

export function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
}

export type RouteHandler = (req: Request, ctx: { params: Promise<never> }) => Promise<Response>

export async function mobileFixtures() {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { hashMobileSecret } = await import('@/lib/mobile/device-auth')
  const run = `MAPI-${process.pid}-${randomUUID().slice(0, 8)}`
  const userIds: string[] = []
  const previousSwitch = await db.setting.findUnique({ where: { key: 'mobile_api_enabled' } })

  const setSwitch = async (on: boolean) => {
    const value = on ? 'true' : 'false'
    await db.setting.upsert({ where: { key: 'mobile_api_enabled' }, create: { key: 'mobile_api_enabled', value }, update: { value } })
  }
  await setSwitch(true)

  const mkDevice = async (options: { role?: 'ADMIN' | 'MANAGER' | 'WAREHOUSE' | 'FINANCE'; requirePin?: boolean; suffix?: string } = {}) => {
    const user = await db.user.create({
      data: { email: `${run}-${randomUUID().slice(0, 8)}@example.test`, name: `Scanner ${options.suffix ?? ''}`.trim(), passwordHash: 'x', role: options.role ?? 'ADMIN' },
    })
    userIds.push(user.id)
    const token = randomBytes(32).toString('base64url')
    const device = await db.mobileDevice.create({
      data: { name: `${run}-zebra`, tokenHash: hashMobileSecret(token), userId: user.id, pairedSessionVersion: user.sessionVersion, requirePin: options.requirePin ?? true },
    })
    return { token, deviceId: device.id, user }
  }

  /** What a PIN sign-in stores; `ageMs` backdates it, to expire it. */
  const signIn = async (deviceId: string, userId: string, ageMs = 0) => {
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } })
    await db.mobileDevice.update({
      where: { id: deviceId },
      data: { operatorUserId: userId, operatorSessionVersion: user.sessionVersion, operatorSeenAt: new Date(Date.now() - ageMs) },
    })
  }

  const call = async (
    route: unknown,
    token: string | null,
    options: { method?: string; url?: string; body?: unknown; params?: Record<string, string>; version?: string | null } = {},
  ) => {
    const handler = route as RouteHandler
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (options.version !== null) headers['x-api-version'] = options.version ?? '1'
    if (token) headers.authorization = `Bearer ${token}`
    const res = await handler(
      new Request(`https://ims.example.test/api/mobile/v1/${options.url ?? 'x'}`, {
        method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      }),
      { params: Promise.resolve((options.params ?? {}) as never) },
    )
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }

  const mkWarehouse = async (suffix: string, data: Record<string, unknown> = {}) => db.warehouse.create({
    data: { code: `${run}-${suffix}`, name: `${run}-${suffix}`, type: 'STANDARD', availableForSale: false, availableForPurchaseOrders: true, syncToStore: false, ...data },
  })

  const mkProduct = async (suffix: string, stock?: { warehouseId: string; qty: number; reserved?: number }, data: Record<string, unknown> = {}) => {
    const product = await db.product.create({ data: { sku: `${run}-${suffix}`, name: `${run}-${suffix}`, type: 'SIMPLE', countryOfOrigin: 'CN', ...data } })
    if (stock) {
      await db.stockLevel.create({ data: { productId: product.id, warehouseId: stock.warehouseId, quantity: stock.qty, reservedQty: stock.reserved ?? 0 } })
      await db.costLayer.create({ data: { productId: product.id, warehouseId: stock.warehouseId, receivedQty: stock.qty, remainingQty: stock.qty, unitCostBase: 2, receivedAt: new Date(Date.now() - 60_000) } })
    }
    return product
  }

  const qtyAt = async (productId: string, warehouseId: string) =>
    Number((await db.stockLevel.findUnique({ where: { productId_warehouseId: { productId, warehouseId } } }))?.quantity ?? 0)

  const restore = async () => {
    await db.mobileDevice.deleteMany({ where: { userId: { in: userIds } } })
    // A user left behind makes the scratch database look installed, and every later concurrency test refuses to run.
    await db.user.deleteMany({ where: { id: { in: userIds } } })
    await db.setting.deleteMany({ where: { key: 'mobile_api_enabled' } })
    if (previousSwitch) await db.setting.create({ data: { key: previousSwitch.key, value: previousSwitch.value } })
  }

  return { db, run, setSwitch, mkDevice, signIn, call, mkWarehouse, mkProduct, qtyAt, restore }
}
