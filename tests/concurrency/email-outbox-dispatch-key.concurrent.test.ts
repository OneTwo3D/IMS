import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * The post-SENT replay window, closed against a real Postgres.
 *
 * Worker A enqueues the invoice email and the drain delivers it (SENT, outside the undelivered-reference index). Worker B, one
 * stale-lock reclaim later, replays the same accounting entry. WITH the lifetime dispatch key B's insert is refused and exactly one
 * row exists; a keyless enqueue (the operator's deliberate resend) is still accepted. Two workers racing the first enqueue also
 * produce exactly one row. Gated behind RUN_DB_CONCURRENCY_TESTS=1: `npm run test:concurrency`.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

async function loadDeps() {
  config({ path: '.env' })
  const [{ db }, { queueEmail }] = await Promise.all([import('@/lib/db'), import('@/lib/email-outbox')])
  return { db, queueEmail }
}

test('a replayed enqueue after the first copy was SENT is refused; a keyless resend is not', { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' }, async (t) => {
  const { db, queueEmail } = await loadDeps()
  const orderId = `o3d-scyw-${randomUUID()}`
  const dispatchKey = `invoice-email:${randomUUID()}`
  t.after(() => db.emailOutbox.deleteMany({ where: { referenceId: orderId } }))
  const input = { kind: 'ACCOUNTING_INVOICE', to: 'nobody@example.invalid', subject: 's', html: 'queued', referenceType: 'SalesOrder', referenceId: orderId }

  assert.deepEqual(await queueEmail({ ...input, dispatchKey }), { queued: true })
  // The drain delivered A's copy: it is now outside email_outbox_undelivered_reference_uq's predicate. (Not PENDING, so nothing can send.)
  const settled = await db.emailOutbox.updateMany({ where: { referenceId: orderId }, data: { status: 'SENT', sentAt: new Date() } })
  assert.equal(settled.count, 1, 'the precondition was not reached: the first copy is not SENT')

  assert.deepEqual(await queueEmail({ ...input, dispatchKey }), { queued: false, reason: 'already_dispatched' })
  assert.equal(await db.emailOutbox.count({ where: { referenceId: orderId } }), 1, 'the replay must not have inserted a row')

  // The operator's deliberate resend carries no key, so it is accepted. Roll it back rather than leave a PENDING row the drain would send.
  const ROLLBACK = new Error('deliberate rollback')
  let accepted = false
  await assert.rejects(db.$transaction(async (tx) => {
    const { to, ...rest } = input
    await tx.emailOutbox.create({ data: { ...rest, toEmail: to, status: 'PENDING' } })
    accepted = true
    throw ROLLBACK
  }), (error: unknown) => error === ROLLBACK)
  assert.equal(accepted, true, 'a keyless resend after delivery must still be accepted')
})

test('two workers racing the same keyed enqueue produce exactly one row', { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' }, async (t) => {
  const { db, queueEmail } = await loadDeps()
  const orderId = `o3d-scyw-${randomUUID()}`
  const dispatchKey = `invoice-email:${randomUUID()}`
  t.after(() => db.emailOutbox.deleteMany({ where: { referenceId: orderId } }))
  const input = { kind: 'ACCOUNTING_INVOICE', to: 'nobody@example.invalid', subject: 's', html: 'queued', referenceType: 'SalesOrder', referenceId: orderId, dispatchKey }
  // Park the row immediately so the drain cannot pick it up while the test runs.
  const outcomes = await Promise.all(Array.from({ length: 6 }, () => queueEmail(input)))
  await db.emailOutbox.updateMany({ where: { referenceId: orderId }, data: { status: 'FAILED' } })
  assert.equal(outcomes.filter((o) => o.queued).length, 1)
  assert.equal(await db.emailOutbox.count({ where: { referenceId: orderId } }), 1)
})
