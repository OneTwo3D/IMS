import { mobileRoute, readMobileJson } from '@/lib/mobile/route'
import { signInOperator, signOutOperator } from '@/lib/mobile/operator'

export const dynamic = 'force-dynamic'

export const POST = mobileRoute({}, async (req, ctx) => {
  const body = await readMobileJson(req, 1024)
  return { operator: await signInOperator(ctx, body.pin) }
})

export const DELETE = mobileRoute({}, async (_req, ctx) => {
  await signOutOperator(ctx)
  return undefined
})
