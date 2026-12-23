import { mobileRoute, readMobileJson } from '@/lib/mobile/route'
import { loadPushState, parsePushUpdate, PUSH_TOKEN_MAX_LENGTH, requirePushAvailable, updatePush } from '@/lib/mobile/push/state'

export const dynamic = 'force-dynamic'

export const GET = mobileRoute({}, async (_req, ctx) => {
  await requirePushAvailable()
  return loadPushState(ctx.deviceId)
})

export const PUT = mobileRoute({}, async (req, ctx) => {
  await requirePushAvailable()
  return updatePush(ctx.deviceId, parsePushUpdate(await readMobileJson(req, PUSH_TOKEN_MAX_LENGTH + 2048)))
})
