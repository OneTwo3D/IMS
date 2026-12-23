import { mobileRoute } from '@/lib/mobile/route'
import { requirePushAvailable, sendTestPush } from '@/lib/mobile/push/state'

export const dynamic = 'force-dynamic'

export const POST = mobileRoute({}, async (_req, ctx) => {
  await requirePushAvailable()
  return sendTestPush(ctx.deviceId)
})
