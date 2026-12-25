import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

import { createTempDirSync } from './temp-dir.ts'

/**
 * Where a stand-in writes its own pid, so a test can ask the kernel whether it is still running.
 * Set for the duration of one test for the same reason PATH is, and restored the same way.
 *
 * THE REAP IS REGISTERED ON THE TEST, NOT ONLY ON THE BODY (o3d-msv1). A body that never settles —
 * which is what a broken kill produces — never reaches its `finally`: the runner reports the timeout
 * and leaves the callback pending, with the stand-in still holding the runner's pipes. `t.after`
 * runs when the test ends however it ended. The `finally` stays for the ordinary path.
 */
export async function withPidFile<T>(t: TestContext, body: (pidFile: string) => Promise<T>): Promise<T> {
  const pidFile = join(createTempDirSync('ims-held-session-pid-'), 'stand-in.pid')
  const restore = process.env.IMS_STAND_IN_PIDFILE
  process.env.IMS_STAND_IN_PIDFILE = pidFile
  t.after(() => reapStandIn(pidFile))
  try {
    return await body(pidFile)
  } finally {
    if (restore === undefined) delete process.env.IMS_STAND_IN_PIDFILE
    else process.env.IMS_STAND_IN_PIDFILE = restore
    reapStandIn(pidFile)
  }
}

/**
 * Kill whatever the stand-in recorded, whatever the test decided — INCLUDING when it failed.
 *
 * The stand-ins these tests use now outlive the tests themselves on purpose, which means a test
 * that fails because nothing killed its child is a test that has left a two-minute `sleep` holding
 * three pipes open on the runner's event loop. The runner would then sit there after the last
 * assertion had been reported, and a suite that hangs after failing is a suite whose failure nobody
 * reads. Cleanup runs AFTER the body or after the test has timed out, so it cannot supply the death
 * test 3 and test 4 assert on: both make that assertion inside the body.
 */
export function reapStandIn(pidFile: string): void {
  let pid = 0
  try {
    pid = Number(readFileSync(pidFile, 'utf8').trim())
  } catch {
    return // the stand-in never ran; there is nothing of it to reap
  }
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // ESRCH — already gone, which is what a passing run looks like.
  }
}
