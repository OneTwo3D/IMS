import assert from 'node:assert/strict'

import { MIN_CRON_SECRET_LENGTH } from '@/lib/cron-secret-validation'

/** The two refusals `assertProductionCronSecretConfigured` raises, as they appear in a server log. */
const CRON_SECRET_BOOT_REFUSAL = /CRON_SECRET (?:is required in production|must be at least \d+ characters in production)/

/**
 * A production server refuses to boot without a long enough `CRON_SECRET`. A test that starts the built
 * server and asserts on some other refusal then fails on whatever it looked for, which reads as a
 * regression in that subject. Call this on the collected log first, so the failure names the real cause.
 * A failure, never a skip: a skip would hide a real regression along with the missing secret.
 */
export function assertBootNotStoppedByCronSecret(serverLog: string): void {
  if (!CRON_SECRET_BOOT_REFUSAL.test(serverLog)) return
  assert.fail(
    `LOCAL SETUP, not the subject of this test: the built server refused to start because CRON_SECRET is missing `
    + `or shorter than ${MIN_CRON_SECRET_LENGTH} characters. Set CRON_SECRET to at least ${MIN_CRON_SECRET_LENGTH} `
    + `characters (exported, or in .env / .env.local) and run again. See docs/development.md.`,
  )
}
