import test from 'node:test'
import { config } from 'dotenv'

/**
 * Imported for its effect, by files that need "no warehouse system is connected": a case then stops its units without a
 * person. CI runs every file in one database, and another file may have left an active connection there. Those are
 * switched off while this file runs and on again afterwards. Import it after './scratch-database-setup'.
 */
if (process.env.RUN_DB_CONCURRENCY_TESTS === '1') {
  let paused: string[] = []
  test.before(async () => {
    config({ path: '.env.local', quiet: true })
    config({ quiet: true })
    const { db } = await import('@/lib/db')
    paused = (await db.wmsConnection.findMany({ where: { active: true }, select: { id: true } })).map((row) => row.id)
    await db.wmsConnection.updateMany({ where: { id: { in: paused } }, data: { active: false } })
  })
  test.after(async () => {
    const { db } = await import('@/lib/db')
    await db.wmsConnection.updateMany({ where: { id: { in: paused } }, data: { active: true } })
  })
}
