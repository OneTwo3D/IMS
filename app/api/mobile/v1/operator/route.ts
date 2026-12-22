import { MobileApiError, mobileRoute, readMobileJson } from '@/lib/mobile/route'
import { signInOperator, signOutOperator } from '@/lib/mobile/operator'

export const dynamic = 'force-dynamic'

export const POST = mobileRoute({}, async (req, ctx) => {
  // A scanner set not to ask for a PIN ignores any PIN session, so none is started. The role in the reply is the one the scanner
  // then acts with.
  if (!ctx.requirePin) {
    throw new MobileApiError(409, 'pin_not_required', 'This scanner does not ask for a PIN, so there is nothing to sign in to.')
  }
  const body = await readMobileJson(req, 1024)
  return { operator: await signInOperator(ctx, body.pin) }
})

export const DELETE = mobileRoute({}, async (_req, ctx) => {
  await signOutOperator(ctx)
  return undefined
})
