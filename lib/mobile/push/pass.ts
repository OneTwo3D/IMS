/** One cron pass: find what is new, then send. One at a time. */
import { acquirePinnedAdvisoryLockOrNull } from '@/lib/db/pinned-advisory-lock'
import { MOBILE_PUSH_PASS_LOCK_KEY } from '@/lib/db/advisory-locks'
import { runPushProducer } from '@/lib/mobile/push/producer'
import { runPushSender, type PushSendPassResult } from '@/lib/mobile/push/sender'

export type MobilePushPassResult =
  | { skipped: true; reason: string }
  | ({ events: number; queued: number; baseline: boolean } & PushSendPassResult)

export async function runMobilePushPass(): Promise<MobilePushPassResult> {
  const lock = await acquirePinnedAdvisoryLockOrNull(MOBILE_PUSH_PASS_LOCK_KEY)
  if (!lock) return { skipped: true, reason: 'another pass is running' }
  try {
    const produced = await runPushProducer()
    if (!produced.enabled) return { skipped: true, reason: 'scanner notifications are switched off' }
    lock.assertHeld('sending')
    const sent = await runPushSender()
    return { events: produced.events, queued: produced.queued, baseline: produced.baseline, ...sent }
  } finally {
    await lock.release()
  }
}
