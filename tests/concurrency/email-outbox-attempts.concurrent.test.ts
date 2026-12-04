/**
 * The email outbox attempt history (`email_outbox_attempts`), against real Postgres.
 *
 * THIS LANE PROVISIONS ITS OWN DATABASE (tests/helpers/throwaway-database.ts) and the drain's client comes from
 * `createEmailOutboxLaneClient`, exactly as tests/concurrency/email-outbox-claim-fence.concurrent.test.ts does. NO EMAIL IS SENT: the sender is a
 * fake that appends to an array.
 *
 * WHAT ONLY POSTGRES CAN SAY HERE: that the shipped migration creates the table and its cascade, that the drain's `create` / `findMany`
 * name real columns (the drain types its client with `unknown` args), and that an ACCEPTED event survives a SENT write that the DATABASE refuses
 * (a BEFORE UPDATE trigger raises on status = 'SENT', which is what a failed settlement looks like from the drain).
 */

import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from 'dotenv'

import type { EmailOutboxHarness } from '@/lib/email-outbox'
import { provisionThrowawayDatabase } from '@/tests/helpers/throwaway-database'

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const T0 = new Date('2026-12-04T10:00:00.000Z')
const T_RECLAIM = new Date('2026-12-04T10:16:00.000Z')
const RECIPIENT = 'attempt-history@example.test'

test(
  'email outbox attempt history on real Postgres',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async (t) => {
    config({ path: '.env.local', quiet: true })
    config({ quiet: true })
    const database = await provisionThrowawayDatabase({ label: 'attempts' })
    const [{ PrismaClient }, { PrismaPg }, { createEmailOutboxLaneClient, processPendingEmailOutbox }, { listEmailAttemptHistory, formatEmailAttemptHistory }] = await Promise.all([
      import('@/app/generated/prisma/client'),
      import('@prisma/adapter-pg'),
      import('@/lib/email-outbox'),
      import('@/lib/email-outbox-parked'),
    ])
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: database.url, max: 3 }) })
    const lane = await createEmailOutboxLaneClient({ url: database.url })

    const drain = (sendEmail: EmailOutboxHarness['sendEmail'], now: Date) => processPendingEmailOutbox({
      harness: { client: lane.client, sendEmail, prepareQueuedEmail: async () => null, logActivity: async () => undefined, now: () => now },
    })
    const seedRow = (id: string, kind = 'PURCHASE_ORDER') => db.emailOutbox.create({
      data: {
        id,
        kind,
        toEmail: RECIPIENT,
        subject: `attempt probe ${id}`,
        html: 'queued',
        referenceType: 'PurchaseOrder',
        referenceId: `ref-${id}`,
        availableAt: new Date(T0.getTime() - 60_000),
      },
    })
    const events = async (id: string) => (await db.emailOutboxAttempt.findMany({ where: { emailOutboxId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).map((a) => a.event)

    try {
      await t.test('an ACCEPTED event survives a SENT write the database refuses; a later suppression reads it', async () => {
        await db.emailOutbox.deleteMany({})
        await seedRow('row-accepted')
        await db.$executeRawUnsafe(`
          CREATE FUNCTION refuse_sent() RETURNS trigger AS $$ BEGIN
            IF NEW.status = 'SENT' THEN RAISE EXCEPTION 'settlement refused for the test'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`)
        await db.$executeRawUnsafe('CREATE TRIGGER refuse_sent_trg BEFORE UPDATE ON email_outbox FOR EACH ROW EXECUTE FUNCTION refuse_sent()')

        const warn = console.warn
        console.warn = () => undefined
        try {
          await drain(async () => ({ success: true, messageId: '<real-1@mail.test>' }), T0)
        } finally {
          console.warn = warn
        }
        const stuck = await db.emailOutbox.findUniqueOrThrow({ where: { id: 'row-accepted' } })
        assert.equal(stuck.status, 'PROCESSING', 'the SENT write was refused, so the row is left for the stale reclaim')
        const accepted = await db.emailOutboxAttempt.findMany({ where: { emailOutboxId: 'row-accepted', event: 'ACCEPTED' } })
        assert.equal(accepted.length, 1)
        assert.equal(accepted[0].providerMessageId, '<real-1@mail.test>')

        await db.$executeRawUnsafe('DROP TRIGGER refuse_sent_trg ON email_outbox')
        await db.emailSuppression.create({ data: { email: RECIPIENT, reason: 'hard bounce', source: 'test' } })
        let sends = 0
        await drain(async () => { sends++; return { success: true } }, T_RECLAIM)
        assert.equal(sends, 0)
        const after = await db.emailOutbox.findUniqueOrThrow({ where: { id: 'row-accepted' } })
        assert.equal(after.status, 'FAILED')
        assert.match(after.lastError ?? '', /^Sent earlier; later suppressed/)
        assert.deepEqual(await events('row-accepted'), ['CLAIMED', 'SEND_ENTERED', 'ACCEPTED', 'CLAIMED', 'SUPPRESSED_BEFORE_DISPATCH'])

        // The read-only admin surface reads the same rows.
        const listed = await listEmailAttemptHistory(db as unknown as Parameters<typeof listEmailAttemptHistory>[0], 'row-accepted')
        assert.equal(listed.length, 5)
        assert.ok(formatEmailAttemptHistory(listed).some((line) => line.includes('ACCEPTED') && line.includes('<real-1@mail.test>')))
      })

      await t.test('a stale PROCESSING row left by a post-send crash is not labelled a pre-dispatch refusal', async () => {
        await db.emailOutbox.deleteMany({})
        await db.emailSuppression.deleteMany({})
        await db.emailOutbox.create({
          data: {
            id: 'row-crashed', kind: 'PURCHASE_ORDER', toEmail: RECIPIENT, subject: 's', html: 'queued', referenceType: 'PurchaseOrder', referenceId: 'ref-crashed',
            status: 'PROCESSING', processingStartedAt: T0, lockedBy: 'dead-worker', sendEnteredAt: T0, availableAt: new Date(T0.getTime() - 60_000),
          },
        })
        // The dead worker's own history: it entered the sender and the answer was ACCEPTED, then it died before the SENT write.
        await db.emailOutboxAttempt.createMany({ data: [
          { emailOutboxId: 'row-crashed', claimToken: 'dead-worker', event: 'CLAIMED', createdAt: T0 },
          { emailOutboxId: 'row-crashed', claimToken: 'dead-worker', event: 'SEND_ENTERED', createdAt: T0 },
          { emailOutboxId: 'row-crashed', claimToken: 'dead-worker', event: 'ACCEPTED', providerMessageId: '<dead@mail.test>', createdAt: T0 },
        ] })
        await db.emailSuppression.create({ data: { email: RECIPIENT, reason: 'complaint', source: 'test' } })
        await drain(async () => { throw new Error('must not send') }, T_RECLAIM)
        const row = await db.emailOutbox.findUniqueOrThrow({ where: { id: 'row-crashed' } })
        assert.equal(row.status, 'FAILED')
        assert.match(row.lastError ?? '', /^Sent earlier; later suppressed/)
        assert.doesNotMatch(row.lastError ?? '', /^Suppressed recipient/)
      })

      await t.test('with no earlier send the plain label stays and the history shows nothing was dispatched', async () => {
        await db.emailOutbox.deleteMany({})
        await seedRow('row-plain', 'ACCOUNTING_INVOICE')
        await drain(async () => { throw new Error('must not send') }, T0)
        const row = await db.emailOutbox.findUniqueOrThrow({ where: { id: 'row-plain' } })
        assert.equal(row.lastError, 'Suppressed recipient: complaint (history records no send attempt)')
        assert.deepEqual(await events('row-plain'), ['CLAIMED', 'SUPPRESSED_BEFORE_DISPATCH'])
      })

      await t.test('deleting an outbox row deletes its history (the cascade)', async () => {
        await db.emailOutbox.deleteMany({})
        assert.equal(await db.emailOutboxAttempt.count(), 0)
      })
    } finally {
      await lane.disconnect().catch(() => undefined)
      await db.$disconnect().catch(() => undefined)
      await database.drop()
    }
  },
)
