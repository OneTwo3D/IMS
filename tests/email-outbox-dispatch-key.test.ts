/**
 * The lifetime dispatch key on the email outbox: a replayed enqueue is refused after the first copy was SENT, while a
 * deliberate keyless send is still accepted.
 *
 * The store below enforces the SAME two uniqueness rules as the database: the partial undelivered-reference index (released at
 * delivery) and the unique dispatchKey index (never released; NULL never collides). The real Postgres is driven in
 * tests/concurrency/email-outbox-dispatch-key.concurrent.test.ts.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  EMAIL_OUTBOX_DISPATCH_KEY_INDEX,
  EMAIL_OUTBOX_UNDELIVERED_REFERENCE_INDEX,
  isDispatchKeyCollision,
  queueEmail,
  type EmailOutboxClient,
} from '@/lib/email-outbox'
import { adapterUniqueViolation, legacyUniqueViolation } from '@/tests/helpers/prisma-unique-error'

type Row = { status: string; kind: string; referenceType: string | null; referenceId: string | null; dispatchKey?: string | null }

function makeStore(): { client: EmailOutboxClient; rows: Row[] } {
  const rows: Row[] = []
  const client = {
    emailOutbox: {
      async create({ data }: { data: Row }) {
        const undelivered = ['PENDING', 'PROCESSING', 'PARKED_SEND_CAP']
        const byKey = data.dispatchKey != null && rows.some((r) => r.dispatchKey === data.dispatchKey)
        const byReference = data.referenceId != null && rows.some((r) =>
          undelivered.includes(r.status) && r.kind === data.kind && r.referenceType === data.referenceType && r.referenceId === data.referenceId)
        // Postgres reports the first violated index; the key index is checked first here, the other order is covered below.
        if (byKey) throw adapterUniqueViolation(['dispatchKey'], { modelName: 'EmailOutbox', constraintName: EMAIL_OUTBOX_DISPATCH_KEY_INDEX })
        if (byReference) {
          throw adapterUniqueViolation(['kind', 'referenceType', 'referenceId'], {
            modelName: 'EmailOutbox', constraintName: EMAIL_OUTBOX_UNDELIVERED_REFERENCE_INDEX,
          })
        }
        rows.push({ ...data, status: data.status ?? 'PENDING' })
        return data
      },
    },
  } as unknown as EmailOutboxClient
  return { client, rows }
}

const invoice = (extra: { dispatchKey?: string } = {}) => ({
  kind: 'ACCOUNTING_INVOICE', to: 'c@example.test', subject: 's', html: 'queued', referenceType: 'SalesOrder', referenceId: 'order-1', ...extra,
})

test('first send with a key is queued and stores the key', async () => {
  const { client, rows } = makeStore()
  assert.deepEqual(await queueEmail(invoice({ dispatchKey: 'invoice-email:log-1' }), { client }), { queued: true })
  assert.equal(rows[0].dispatchKey, 'invoice-email:log-1')
})

test('replay AFTER the first copy was SENT is refused as already_dispatched: one email only', async () => {
  const { client, rows } = makeStore()
  assert.deepEqual(await queueEmail(invoice({ dispatchKey: 'invoice-email:log-1' }), { client }), { queued: true })
  rows[0].status = 'SENT' // the drain delivered worker A's copy, leaving the undelivered-reference index's predicate
  assert.deepEqual(
    await queueEmail(invoice({ dispatchKey: 'invoice-email:log-1' }), { client }),
    { queued: false, reason: 'already_dispatched' },
  )
  assert.equal(rows.length, 1, 'the replay must not have inserted a second row')
})

test('replay BEFORE delivery is also reported as a refusal, whichever index Postgres names', async () => {
  const { client, rows } = makeStore()
  await queueEmail(invoice({ dispatchKey: 'invoice-email:log-1' }), { client })
  const outcome = await queueEmail(invoice({ dispatchKey: 'invoice-email:log-1' }), { client })
  assert.equal(outcome.queued, false)
  assert.equal(rows.length, 1)
  // The reference index can be the one reported instead: a keyed enqueue still treats it as a non-error refusal.
  const reference = {
    emailOutbox: { async create() { throw adapterUniqueViolation(['kind', 'referenceType', 'referenceId'], { constraintName: EMAIL_OUTBOX_UNDELIVERED_REFERENCE_INDEX }) } },
  } as unknown as EmailOutboxClient
  assert.deepEqual(await queueEmail(invoice({ dispatchKey: 'k' }), { client: reference }), { queued: false, reason: 'already_queued' })
})

test('a deliberate keyless re-send after delivery (the operator resend) is still accepted', async () => {
  const { client, rows } = makeStore()
  await queueEmail(invoice({ dispatchKey: 'invoice-email:log-1' }), { client })
  rows[0].status = 'SENT'
  assert.deepEqual(await queueEmail(invoice(), { client }), { queued: true })
  rows[1].status = 'SENT'
  assert.deepEqual(await queueEmail(invoice(), { client }), { queued: true }, 'a second operator resend, keyless, is not refused either')
  assert.equal(rows.length, 3)
})

test('a different key for the same order is a different dispatch', async () => {
  const { client, rows } = makeStore()
  await queueEmail(invoice({ dispatchKey: 'invoice-email:log-1' }), { client })
  rows[0].status = 'SENT'
  assert.deepEqual(await queueEmail(invoice({ dispatchKey: 'invoice-email:log-2' }), { client }), { queued: true })
})

test('a dispatch-key violation is only swallowed when the caller passed a key; other unique violations still throw', async () => {
  const keyed = {
    emailOutbox: { async create() { throw adapterUniqueViolation(['dispatchKey'], { constraintName: EMAIL_OUTBOX_DISPATCH_KEY_INDEX }) } },
  } as unknown as EmailOutboxClient
  await assert.rejects(() => queueEmail(invoice(), { client: keyed }), /Unique constraint failed/)
  const other = {
    emailOutbox: { async create() { throw adapterUniqueViolation(['id'], { modelName: 'EmailOutbox' }) } },
  } as unknown as EmailOutboxClient
  await assert.rejects(() => queueEmail(invoice({ dispatchKey: 'k' }), { client: other }), /Unique constraint failed/)
})

test('isDispatchKeyCollision matches both P2002 shapes and nothing else', () => {
  assert.equal(isDispatchKeyCollision(adapterUniqueViolation(['dispatchKey'], { constraintName: EMAIL_OUTBOX_DISPATCH_KEY_INDEX })), true)
  assert.equal(isDispatchKeyCollision(legacyUniqueViolation(EMAIL_OUTBOX_DISPATCH_KEY_INDEX)), true)
  assert.equal(isDispatchKeyCollision(legacyUniqueViolation(['dispatchKey'])), true)
  assert.equal(isDispatchKeyCollision(adapterUniqueViolation(['kind', 'referenceType', 'referenceId'])), false)
  assert.equal(isDispatchKeyCollision(new Error('boom')), false)
  assert.equal(isDispatchKeyCollision(null), false)
})

test('wiring: only the Xero INVOICE_EMAIL handler passes a dispatch key; the operator action passes none', () => {
  const processor = readFileSync(new URL('../lib/connectors/xero/sync-processor.ts', import.meta.url), 'utf8')
  assert.match(processor, /sendAccountingInvoiceEmailInternal\(orderId, \{ dispatchKey: `invoice-email:\$\{entryId\}` \}\)/)
  const action = readFileSync(new URL('../app/actions/email.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(action, /dispatchKey/, 'an operator\'s resend must stay possible, so the server action must not mint a key')
  const accountingEmail = readFileSync(new URL('../lib/accounting-email.ts', import.meta.url), 'utf8')
  assert.match(accountingEmail, /dispatchKey: options\.dispatchKey/)
})

test('the migration is additive: a nullable column and a unique index with no predicate', () => {
  const sql = readFileSync(new URL('../prisma/migrations/20261212100000_email_outbox_dispatch_key/migration.sql', import.meta.url), 'utf8')
  assert.equal(sql.split('\n')[0], '-- expand-only')
  assert.match(sql, /ADD COLUMN "dispatchKey" TEXT;/)
  assert.doesNotMatch(sql, /NOT NULL|DROP|DELETE|UPDATE /)
  assert.match(sql, /CREATE UNIQUE INDEX "email_outbox_dispatchKey_key" ON "email_outbox"\("dispatchKey"\);/)
  assert.doesNotMatch(sql, /WHERE/)
})
