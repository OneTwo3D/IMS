import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test, { mock } from 'node:test'

/**
 * o3d-xl63 ROUND 4 — A CLAIM THAT IS GONE BEFORE THE POST BEGINS.
 *
 * Round 3 anchored the PERSIST's deadline to the row's claim, so the record of a completed post can
 * never still be running when another worker may reclaim the row. It said nothing about the other end
 * of the same window: the claim can be gone before the post ever starts.
 *
 * `processEntry` is not a POST. It reads the granted scopes, resolves or creates the Xero contact,
 * looks items up — and every one of those goes through the rate-limited client, whose own header puts
 * the worst case between the first HTTP call and the last at three 90-second Retry-After sleeps plus
 * three 60-second minute-limit waits. Put a few of those in front of the document post and the
 * fifteen-minute claim is spent before anything is sent. The next sweep tick then finds the row past
 * the stale cutoff, re-claims it, and posts the document — and this worker posts it too.
 *
 * The fix re-TAKES the claim at the instant the remote write begins, fenced on the exact
 * `processingStartedAt` this worker wrote. Matched: the runway restarts from here. Not matched:
 * nothing is posted at all, which is the cheapest possible outcome for a lost claim.
 */

type UpdateManyArgs = { where: Record<string, unknown>; data: Record<string, unknown> }

const state = {
  updateMany: [] as UpdateManyArgs[],
  /** Counts returned by successive updateMany calls: [claim, re-take, ...]. */
  updateManyCounts: [] as number[],
  updateManyCount: 1,
  transactionAttempts: 0,
  pending: [] as Array<Record<string, unknown>>,
  pendingServed: false,
  posted: [] as string[],
  activity: [] as Array<{ action?: string; description?: string }>,
}

/**
 * A permissive database double: the sweep touches far more than this test cares about, and the only
 * calls that carry meaning here are the two `accountingSyncLog.updateMany`s — the claim and the
 * re-take — and whether any transaction ran at all.
 */
function makeDbDouble(): Record<string, unknown> {
  const model = new Proxy({}, {
    get: (_target, method: string) => async (args: UpdateManyArgs) => {
      switch (method) {
        case 'updateMany': {
          state.updateMany.push(args)
          const next = state.updateManyCounts.shift()
          return { count: next ?? state.updateManyCount }
        }
        case 'count': return 0
        case 'findMany': {
          if (state.pendingServed) return []
          state.pendingServed = true
          return state.pending
        }
        // The sales order the invoice belongs to: readable and not cancelled, so the
        // cancelled-order guard lets the post through and the claim guard is the only thing
        // that can stop it.
        case 'findUnique': return { id: 'so-1', customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: 0, storeCreditAssessment: null }
        case 'findFirst': return null
        default: return {}
      }
    },
  })
  // The sync-log delegate: `findUnique` answers from the pending rows this test seeded, so the
  // post-claim re-read sees the payload the row actually carries. Every other method falls through
  // to the permissive `model`.
  const syncLogModel = new Proxy({}, {
    get: (_target, method: string) => {
      if (method !== 'findUnique') return (model as Record<string, unknown>)[method]
      return async (args: { where?: { id?: string } }) =>
        state.pending.find((row) => row.id === args?.where?.id) ?? null
    },
  })
  const db: Record<string, unknown> = new Proxy({}, {
    get: (_target, key: string) => {
      if (key === '$transaction') {
        return async (arg: unknown) => {
          state.transactionAttempts += 1
          return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(db) : []
        }
      }
      if (key === 'then') return undefined
      // Raw-SQL delegates must be FUNCTIONS. The generic `model` proxy below answers method access,
      // so returning it for these made them objects and the caller died on "is not a function".
      //  • `$queryRaw`  — o3d-7o0's `SELECT ... FOR UPDATE` row lock, merged into development as part
      //    of #639. Un-taught, the cancelled-order guard failed with "could not read sales order",
      //    which this file reported as "nothing was posted" — i.e. as a claim failure, which it isn't.
      //  • `$executeRaw` — o3d-clxw r4's database-clock stamp on the SYNCED transition.
      if (key === '$queryRaw' || key === '$queryRawUnsafe') {
        // o3d-jit6: ONE of these raw reads has a meaningful answer — `planCreateDispatch` asks the
        // DATABASE for `clock_timestamp()` and REFUSES the create when it cannot have it. Answering
        // every raw read with `[]` therefore stopped the manual-journal branch one statement before
        // the claim fence, so no dispatch record was ever minted and any test asserting that one was
        // NOT minted passed vacuously — including with the defect reintroduced.
        return async (query?: TemplateStringsArray) => {
          const sql = Array.isArray(query) ? query.join(' ') : String(query ?? '')
          return sql.includes('clock_timestamp') ? [{ now: new Date() }] : []
        }
      }
      if (key === '$executeRaw' || key === '$executeRawUnsafe') return async () => 1
      // o3d-5ct (#618): the sweep no longer posts from the row object the batch `findMany` returned.
      // Once the claim lands it RE-READS the payload by id, because the snapshot was taken before the
      // claim and a corrective writer may have rewritten the row in between.
      //
      // The generic `model` proxy answers every `findUnique` with the SALES ORDER above, so the
      // re-read returned `{ id: 'so-1', customerId, status }` as the payload, the invoice lost its
      // number and lines, and nothing posted — which this file reported as "the ordinary path must be
      // untouched by the guard", i.e. as a claim-fence regression, which it is not. The sync-log
      // delegate therefore answers about SYNC LOGS; everything else still falls through to `model`.
      if (key === 'accountingSyncLog') return syncLogModel
      return model
    },
  })
  return db
}

mock.module('@/lib/db', {
  namedExports: {
    db: makeDbDouble(),
    POST_REMOTE_PERSIST_TX_OPTIONS: { maxWait: 11_000, timeout: 15_000 },
  },
})
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async (entry: { action?: string; description?: string }) => { state.activity.push(entry) },
    logActivityPersisted: async (entry: { action?: string; description?: string }) => { state.activity.push(entry); return true },
  },
})
mock.module('@/lib/connectors/xero/auth', {
  namedExports: {
    getGrantedScopes: async () => null,
    // o3d-k26m.5 (merged into development after this double was written): the sales-invoice CREATE
    // asks the LEDGER who holds the invoice number before it sends anything, and that lookup resolves
    // the connection itself. Without this the lookup throws, the fence FAILS CLOSED, and the control
    // case never posts — so the test reads as a claim failure when nothing about claims went wrong.
    getAccessToken: async () => ({ accessToken: 'access-1', tenantId: 'tenant-A' }),
  },
})
// NOBODY holds this number, said by the organisation this worker is connected to. Mocked rather than
// driven through HTTP because this file is about the claim taken before a remote write; number
// ownership is pinned in tests/connectors/xero-invoice-number-post-slot.
mock.module('@/lib/connectors/xero/invoice-number-claim', {
  namedExports: {
    lookupXeroInvoiceNumberClaim: async () => ({ ok: true, claims: [], tenantId: 'tenant-A' }),
  },
})
mock.module('@/lib/connectors/xero/invoices', {
  namedExports: {
    pushSalesInvoice: async (data: { invoiceNumber: string }) => {
      state.posted.push(data.invoiceNumber)
      return { success: true, invoiceId: 'XERO-INV-1', invoiceNumber: data.invoiceNumber }
    },
    updateSalesInvoice: async () => ({ success: true, invoiceId: 'XERO-INV-1' }),
  },
})

const processor = () => import('@/lib/connectors/xero/sync-processor')

function reset(): void {
  state.updateMany = []
  state.updateManyCounts = []
  state.updateManyCount = 1
  state.transactionAttempts = 0
  state.pending = []
  state.pendingServed = false
  state.posted = []
  state.activity = []
}

function pendingSalesInvoice(): Record<string, unknown> {
  return {
    id: 'log-1',
    connector: 'xero',
    type: 'SALES_INVOICE',
    status: 'PENDING',
    referenceType: 'SalesOrder',
    referenceId: 'so-1',
    externalTransactionId: null,
    retryCount: 0,
    errorMessage: null,
    processingStartedAt: null,
    payload: { invoiceNumber: 'INV-1', contactName: 'A Customer', date: '2026-08-20', currency: 'GBP', lines: [] },
  }
}

test('the claim is RE-TAKEN at the instant the remote write begins, fenced on this worker\'s own timestamp', async () => {
  reset()
  const { renewClaimForRemoteWrite, claimHeldFrom } = await processor()
  const heldFrom = new Date('2026-08-20T10:00:00.000Z')

  // A fixed claim says so explicitly (r6): the fence takes a claim, and a bare `Date` no longer compiles.
  const renewed = await renewClaimForRemoteWrite('log-1', claimHeldFrom(heldFrom))

  assert.ok(renewed instanceof Date)
  assert.ok(renewed.getTime() > heldFrom.getTime(),
    'the runway restarts HERE, so the post and the persist that follows get the whole claim, not the remainder')
  assert.equal(state.updateMany.length, 1)
  const [{ where, data }] = state.updateMany
  assert.equal(where.id, 'log-1')
  assert.equal(where.connector, 'xero')
  assert.equal(where.status, 'PROCESSING')
  assert.deepEqual(where.processingStartedAt, heldFrom,
    'fenced on the EXACT claim this worker wrote — anything looser would re-take a claim someone else holds')
  assert.deepEqual(data.processingStartedAt, renewed)
})

test('a claim taken by another worker returns null, and nothing else is written', async () => {
  reset()
  state.updateManyCount = 0
  const { renewClaimForRemoteWrite, claimHeldFrom } = await processor()

  const renewed = await renewClaimForRemoteWrite('log-1', claimHeldFrom(new Date('2026-08-20T10:00:00.000Z')))

  assert.equal(renewed, null, 'null is what stops the post — a check that only logged would still send the document')
  assert.equal(state.transactionAttempts, 0)
})

test('r4 #2: a persist reached on a LAPSED claim runs no transaction at all, and still records the id', async () => {
  reset()
  const { persistPostedXeroDocument, claimHeldFrom } = await processor()
  const staleAfterMs = 15 * 60 * 1000

  const recorded = await persistPostedXeroDocument({
    entry: { id: 'log-77', type: 'INVOICE_PAYMENT', referenceType: 'SalesInvoice', referenceId: 'inv-77' },
    payload: {},
    externalId: 'PAY-77',
    // Claimed a full stale-window ago: there is nothing left of it.
    claim: claimHeldFrom(new Date(Date.now() - staleAfterMs - 1_000)),
  })

  // `{ persisted: false, reason: 'pool-exhausted' }` rather than a bare `false`: the persist now names
  // which failure it hit, so the outbox runner can bury a refused document permanently and leave a
  // pool-exhausted job alone. The property asserted here is unchanged.
  assert.deepEqual(recorded, { persisted: false, reason: 'pool-exhausted' },
    'the caller is told the row was not recorded normally')
  assert.equal(state.transactionAttempts, 0,
    'the ordinary persist updates the row BY ID with no claim fence — under a lapsed claim it must not run at all')

  // What DOES run is the give-up path's single statement, which is claim-fenced and therefore safe.
  assert.equal(state.updateMany.length, 1)
  const [{ where, data }] = state.updateMany
  assert.equal(where.id, 'log-77')
  assert.ok(where.processingStartedAt, 'the terminal write is fenced on the claim; the persist it replaced was not')
  assert.equal(data.externalTransactionId, 'PAY-77', 'and the id of the document Xero holds is still recovered')
})

test('both sweep paths open the lease before posting and anchor the persist to the claim it currently holds', () => {
  // Structural, in the style of the round-3 test one file over: the guard's whole value is that it sits
  // between the claim and the post, and nothing about a passing behavioural test would notice it being
  // moved or dropped.
  //
  // r5 #1 restates round 4's property against the lease that replaced the bare re-take: the re-take now
  // happens INSIDE `openRemoteWriteLease`, and the persist anchors to `lease.heldFrom()` — the claim as
  // it stands after the last fence — rather than to a timestamp captured before processEntry ran.
  const source = readFileSync(new URL('../../lib/connectors/xero/sync-processor.ts', import.meta.url), 'utf8')
  const lines = source.split('\n')
  const postSites = lines.flatMap((line, index) => (line.includes('await processEntry(entry.id,') ? [index] : []))
  assert.equal(postSites.length, 2, 'the direct path and the outbox path — if this changed, so did the fix')

  for (const index of postSites) {
    const before = lines.slice(Math.max(0, index - 26), index).join('\n')
    assert.match(before, /openRemoteWriteLease\(entry\.id, claimedAt/,
      `the remote write at line ${index + 1} must open the lease (which re-takes the claim) first`)
    assert.match(before, /if \(!lease\)/,
      `and must post NOTHING when the claim is already gone (line ${index + 1})`)
    // o3d-e2mz: the call now carries the ATTEMPT as well as the lease — two fences answering two
    // different questions (do I still own this row / is this still the attempt I claimed). The lease
    // must still be there, and must still be the LEASE rather than a snapshot of it.
    // o3d-dzip added the durable origin record to the arguments (the column plus retention's
    // compaction instant, Codex r1 finding 1); the LEASE and the ATTEMPT must still be the last two,
    // and must still be the lease itself rather than a snapshot of it.
    assert.match(lines[index], /payload, origin, lease, attempt\)/,
      `and everything downstream must fence on the lease, not on the claim taken before the deferral checks`)
  }

  const persistSites = lines.flatMap((line, index) => (line.includes('await persistPostedXeroDocument({') ? [index] : []))
  assert.equal(persistSites.length, 2)
  for (const index of persistSites) {
    assert.match(lines.slice(index, index + 16).join('\n'), /claim: lease,/,
      `the persist at line ${index + 1} must be handed the LEASE, so every statement it makes reads the `
        + `claim the row currently carries; a \`lease.heldFrom()\` snapshot here is the r6 finding`)
    assert.doesNotMatch(lines.slice(index, index + 16).join('\n'), /claimedAt: lease\.heldFrom\(\)/,
      `and must NOT snapshot it (line ${index + 1})`)
  }

  // And the outbox path must pass its job in, or the queue-side lock is never renewed.
  const outboxLease = lines.findIndex((line) => line.includes('openRemoteWriteLease(entry.id, claimedAt, job') /* #1127 R2: followed by the custody options for STAMPING_CUSTODY_KEPT_TYPES */)
  assert.ok(outboxLease > 0,
    'the outbox path must hand its job to the lease so every fence renews the OUTBOX lock as well as the row claim')
})

test('r5 #1: EVERY remote mutation in processEntry is fenced immediately before it, and the fence is the last statement', () => {
  // Round 4 fenced once, in front of the whole entry, and said so in its own commit message: "time
  // burnt inside the processor between the re-take and each individual push call is still unfenced".
  // This is the test for the part that was left. It is structural because that is the only way to
  // catch the failure that matters — a NEW case added to the switch with no fence in front of it,
  // which no behavioural test of the existing cases would ever notice.
  const source = readFileSync(new URL('../../lib/connectors/xero/sync-processor.ts', import.meta.url), 'utf8')
  const wholeBody = source.slice(source.indexOf('async function processEntry('), source.indexOf('async function updateBackReference('))
  // o3d-hqvrp.39: the credit-note settlement is its own function (processCreditNoteAllocation) inside this span. It is held to the same rule by the second half of
  // this test; it is cut out of the first half because it shares two of the call names below (the allocation PUT) with the purchase branch.
  const hostedStart = wholeBody.indexOf('async function processCreditNoteAllocation(')
  const hostedEnd = wholeBody.indexOf('\nexport async function processClaimedEntry(', hostedStart)
  assert.ok(hostedStart > 0 && hostedEnd > hostedStart, 'the hosted settlement function is found')
  const hostedLines = wholeBody.slice(hostedStart, hostedEnd).split('\n')
  const body = wholeBody.slice(0, hostedStart) + wholeBody.slice(hostedEnd)
  const lines = body.split('\n')

  // Every call in processEntry that MUTATES something outside this database.
  const mutations = [
    'await pushSalesInvoice(',
    'await updateSalesInvoice(',
    'await pushPurchaseBill(',
    'await updatePurchaseBill(',
    'await xeroUploadAttachment(',
    'await sendAccountingInvoiceEmailInternal(',
    'await pushInvoiceNoteToWc(',
    'return pushCreditNote(',
    // o3d-ngmt.22: the status write that voids the credit note of a deleted refund (it reads the document first, then writes, all inside this one call).
    'await voidCreditNote(',
    'return pushPurchaseCreditNote(',
    'await allocatePurchaseCreditNote(',
    // o3d-jit6 r2 #1: the journal's own gates were lifted out of the post (`prepareManualJournal`,
    // pure and above the mint), so what remains below the fence is a body that has already cleared
    // every check. The MUTATION is still exactly one call, in exactly one place.
    //
    // r3: awaited into a local rather than returned directly, because the branch now READS what the
    // post reports about whether it reached the wire (`reachedTheWire`) before it decides what kind
    // of failure this was. That is an observation, not a gate: it refuses nothing and it is still
    // this one call that mutates Xero, still immediately below the fence.
    'await postPreparedManualJournal(',
  ]
  // The two `xeroPost('Payments'` sites are matched separately: the same text appears twice.
  const paymentSites = lines.flatMap((line, index) => (line.includes("xeroPost<{ Payments?: Array<{ PaymentID: string }> }>('Payments'") ? [index] : []))
  assert.equal(paymentSites.length, 2, 'INVOICE_PAYMENT and BILL_PAYMENT — a payment has no natural key Xero dedupes on')

  const sites = [...paymentSites]
  for (const needle of mutations) {
    const found = lines.flatMap((line, index) => (line.includes(needle) ? [index] : []))
    assert.equal(found.length, 1, `expected exactly one call site for ${needle} — the list above has drifted from the code`)
    sites.push(found[0])
  }

  for (const index of sites) {
    // IMMEDIATELY before: the fence's value is that nothing awaitable happens between proving the
    // claim and using it. One line of leeway, for the comment the fence carries.
    const preceding = lines.slice(Math.max(0, index - 2), index)
    assert.ok(
      preceding.some((line) => line.includes('if (!fence.ok) return fence.result')),
      `the remote mutation at processEntry line ${index + 1} (${lines[index].trim().slice(0, 60)}) is NOT fenced `
        + `immediately before it — a claim proven earlier in the entry has had every preparation call since to lapse`,
    )
  }

  assert.equal(
    lines.filter((line) => line.includes('await lease.fenceBeforeRemoteWrite(')).length,
    sites.length,
    'every fence must belong to a mutation and every mutation to a fence — a spare one is a renewal protecting nothing',
  )

  // The hosted credit-note settlement: its two requests (an allocation PUT and a refund payment POST) each have their own fence directly above them.
  const hostedMutations = ['await allocatePurchaseCreditNote(', 'await refundSalesCreditNote(']
  for (const needle of hostedMutations) {
    const found = hostedLines.flatMap((line, index) => (line.includes(needle) ? [index] : []))
    assert.equal(found.length, 1, `expected exactly one call site for ${needle} in the hosted settlement`)
    assert.ok(
      hostedLines.slice(Math.max(0, found[0] - 2), found[0]).some((line) => line.includes('if (!fence.ok) return fence.result') || line.includes('if (!refundFence.ok) return refundFence.result')),
      `${needle} in the hosted settlement is NOT fenced immediately before it`,
    )
  }
  assert.equal(
    hostedLines.filter((line) => line.includes('await lease.fenceBeforeRemoteWrite(')).length,
    hostedMutations.length,
    'the hosted settlement has one fence per request, and no spare one',
  )
})

test('the whole file is censused: every fence call and every direct remote write is accounted for, whatever its name or form', () => {
  const source = readFileSync(new URL('../../lib/connectors/xero/sync-processor.ts', import.meta.url), 'utf8')
  // Comments and doc blocks carry the very names searched for; only code lines count.
  const code = source.split('\n').map((line, index) => ({ line, number: index + 1 })).filter(({ line }) => {
    const t = line.trim()
    return !(t.startsWith('*') || t.startsWith('//') || t.startsWith('/*'))
  })

  // (1) EVERY call of the lease's fence in the file, awaited or not, through any variable (`lease.`, `params.lease.`, a passed-in function...).
  // The definition (`async fenceBeforeRemoteWrite(`) and the type member (`fenceBeforeRemoteWrite: (`) are not calls.
  // One entry per CALL, not per line: two calls squeezed onto one line are two fences.
  const fenceCalls = code.flatMap(({ line, number }) => {
    const hasDefinition = /(async\s+|^\s*)fenceBeforeRemoteWrite\(/.test(line) || /fenceBeforeRemoteWrite:\s*\(/.test(line)
    const calls = [...line.matchAll(/fenceBeforeRemoteWrite\(\s*(?:'([^']+)'|(\w+))?/g)].map((m) => ({ line, number, op: m[1] ?? m[2] ?? '' }))
    return hasDefinition ? calls.slice(1) : calls
  })
  // The fences OUTSIDE the tested spans (processEntry and the hosted settlement) are pinned by the FUNCTION that holds them, not by an operation name or a count: a new fence of any name in a
  // new function goes red here, and so does a second fence in an allowed one.
  const allLines = source.split('\n')
  const enclosingFunction = (n: number): string => {
    for (let i = n - 1; i >= 0; i -= 1) {
      const m = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)/.exec(allLines[i])
      if (m) return m[1]
    }
    return ''
  }
  const OUTSIDE_THE_TESTED_SPANS: Record<string, string> = {
    storeCreditAllocationFence: 'asked by settleStoreCreditAllocations before each allocation request',
    purchaseCreditNoteAllocationProofForEntry: 'LOCAL outcome (SYNCED for a row Xero already holds): no remote mutation below it, by design',
  }
  // Every other fence call must be one the structural test above counts: a literal-operation fence in processEntry or the hosted settlement,
  // or the one passed-through `(step)` of the document delete helper (which fences every step it takes).
  const spanStart = source.indexOf('async function processEntry(')
  const spanEnd = source.indexOf('async function updateBackReference(')
  const inSpan = (n: number) => n > source.slice(0, spanStart).split('\n').length && n <= source.slice(0, spanEnd).split('\n').length
  const outside = fenceCalls.filter(({ number }) => !inSpan(number))
  const outsideByFunction = new Map<string, number>()
  for (const { number } of outside) outsideByFunction.set(enclosingFunction(number), (outsideByFunction.get(enclosingFunction(number)) ?? 0) + 1)
  assert.deepEqual([...outsideByFunction.entries()].sort(), Object.keys(OUTSIDE_THE_TESTED_SPANS).sort().map((name) => [name, 1]), `fence calls outside processEntry are exactly one in each allowed function; found:\n${outside.map(({ line, number }) => `${number}: ${line.trim()}`).join('\n')}`)
  const inSpanOps = fenceCalls.filter(({ number }) => inSpan(number)).map(({ op }) => op)
  assert.equal(inSpanOps.filter((op) => op === 'step').length, 1, 'the document delete helper receives its fence as a function: exactly one pass-through')
  assert.ok(inSpanOps.every((op) => typeof op === 'string' && op.length > 0), 'every other fence in processEntry names its operation with a literal')

  // (1b) NO ALIAS of the fence: `const f = lease.fenceBeforeRemoteWrite; await f('x')` or a bind / destructure would hide a call from the census above. Every mention of the name in code is a
  // call, the type member, or the definition.
  const aliasMentions = code.filter(({ line }) => {
    const bare = [...line.matchAll(/(?<!')fenceBeforeRemoteWrite\b(?!\s*[(:]|')/g)]
    return bare.length > 0 || /\.fenceBeforeRemoteWrite\s*\.(bind|call|apply)\b/.test(line) || /\{[^}]*\bfenceBeforeRemoteWrite\b[^}]*\}\s*=/.test(line)
  })
  assert.deepEqual(aliasMentions.map(({ number, line }) => `${number}: ${line.trim()}`), [], 'the fence is only ever CALLED in place, never aliased, bound or destructured')
  // `Pick<RemoteWriteLease, 'fenceBeforeRemoteWrite'>` names it in a quoted type position: not an alias, and excluded by its quotes.

  // (1c) THE STORE-CREDIT FENCE IS STRUCTURAL: the settlement function is handed a fence built from the lease, the fence's body asks the lease, and the allocation request in the settlement
  // module sits directly below a refusing `await fence()`.
  const settleCalls = [...source.matchAll(/settleStoreCreditAllocations\(([\s\S]*?)\n\s*\)/g)].filter((m) => !/^\s*(?:allocations|import)/.test(m[0]) && m[1].includes('invoiceId'))
  assert.ok(settleCalls.length >= 1, 'settleStoreCreditAllocations is called')
  for (const call of settleCalls) assert.match(call[1], /storeCreditAllocationFence\(lease\)/, 'every settleStoreCreditAllocations call is passed the lease-built fence as its argument')
  const fenceFn = source.slice(source.indexOf('function storeCreditAllocationFence('), source.indexOf('type StoreCreditPrep'))
  assert.match(fenceFn, /await lease\.fenceBeforeRemoteWrite\(/, 'the store-credit fence asks the lease')
  assert.match(fenceFn, /fence\.ok \? \{ ok: true \} : \{ ok: false/, 'and passes the refusal through')
  const settlement = readFileSync(new URL('../../lib/connectors/xero/store-credit-settlement.ts', import.meta.url), 'utf8')
  const settleFn = settlement.slice(settlement.indexOf('export async function settleStoreCreditAllocations('))
  const allocateAt = [...settleFn.matchAll(/deps\.allocate\(/g)]
  assert.equal(allocateAt.length, 1, 'one allocation request in the settlement')
  const beforeAllocate = settleFn.slice(0, allocateAt[0].index)
  const fenceAt = beforeAllocate.lastIndexOf('await fence()')
  assert.ok(fenceAt > 0, 'the allocation request is preceded by the fence')
  const between = beforeAllocate.slice(fenceAt)
  assert.match(between, /if \(!allowed\.ok\) \{[\s\S]*?continue\s*\}/, 'a refused fence skips the request')
  assert.equal((between.match(/\bawait\b/g) ?? []).length, 2, 'nothing awaitable sits between the fence and the request except the fence itself and the request\'s own await')

  // (2) EVERY direct remote write primitive in the file (not only the ones named in the structural test), each with a fence immediately above.
  const primitive = /\b(xeroPost|xeroPut|xeroPatch|xeroDelete|xeroUploadAttachment)\b\s*[<(]/
  const writes = code.filter(({ line }) => primitive.test(line) && !line.includes('import '))
  assert.equal(writes.length, 3, `direct remote writes in sync-processor.ts: two payment POSTs and the attachment upload; found:\n${writes.map((w) => `${w.number}: ${w.line.trim()}`).join('\n')}`)
  const all = source.split('\n')
  for (const { number, line } of writes) {
    assert.ok(
      all.slice(Math.max(0, number - 4), number - 1).some((l) => l.includes('if (!fence.ok) return fence.result')),
      `the direct remote write at line ${number} (${line.trim().slice(0, 60)}) has no claim fence immediately above it`,
    )
  }
  // KNOWN GAPS of (3): a helper that writes through a second function in its module (one level of delegation) is not found; a helper imported from outside lib/connectors/xero/ (or through an
  // index module) is not scanned; a helper passed as a value rather than called is not seen by the call-site check. None exists today.
  // (3) REMOTE-WRITING HELPERS OUTSIDE processEntry. The remote helpers the processor imports from its sibling Xero modules (those whose exported body contains a direct write primitive) are
  // derived from the modules themselves, pinned as a set so a new one is a decision, and every CALL of one anywhere in sync-processor.ts has a claim fence directly above it.
  const xeroDir = new URL('../../lib/connectors/xero/', import.meta.url)
  const helperNames: string[] = []
  for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'(?:\.\/|@\/lib\/connectors\/xero\/)([\w-]+)'/g)) {
    if (m[2] === 'api') continue
    const modulePath = new URL(`${m[2]}.ts`, xeroDir)
    assert.ok(existsSync(modulePath), `the helper module ${m[2]} imported by sync-processor.ts is found (a module the census cannot read is a hole in it)`)
    const text = readFileSync(modulePath, 'utf8')
    for (const raw of m[1].split(',')) {
      const name = raw.trim().split(/\s+as\s+/)[0]
      if (!name || name.startsWith('type ')) continue
      const def = new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`).exec(text)
      if (!def) continue
      const rest = text.slice(def.index + 1)
      const next = rest.search(/\n(?:export\s+|function\s|async\s+function\s)/)
      if (primitive.test(next < 0 ? rest : rest.slice(0, next))) helperNames.push(name)
    }
  }
  assert.deepEqual(
    [...helperNames].sort(),
    ['allocatePurchaseCreditNote', 'postPreparedManualJournal', 'pushCreditNote', 'pushPurchaseBill', 'pushPurchaseCreditNote', 'pushSalesInvoice', 'refundSalesCreditNote', 'updatePurchaseBill', 'updateSalesInvoice', 'voidCreditNote'],
    'the remote-writing helpers sync-processor.ts imports: a new one must be added here AND fenced at its call',
  )
  for (const name of helperNames) {
    const calls = code.filter(({ line }) => new RegExp(`\\b${name}\\s*\\(`).test(line) && !/^\s*import\b/.test(line) && !new RegExp(`function\\s+${name}\\b`).test(line))
    assert.ok(calls.length >= 1, `${name} is called`)
    for (const { number, line } of calls) {
      assert.ok(
        all.slice(Math.max(0, number - 4), number - 1).some((l) => l.includes('if (!fence.ok) return fence.result') || l.includes('if (!refundFence.ok) return refundFence.result')),
        `the call of the remote helper ${name} at line ${number} (${line.trim().slice(0, 60)}) has no claim fence immediately above it`,
      )
    }
  }
})

test('the sweep POSTS NOTHING when the claim was taken between claiming and posting', async () => {
  reset()
  process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = 'false'
  state.pending = [pendingSalesInvoice()]
  // The claim succeeds; the re-take at the instant of the post finds the row already gone — which is
  // what a sweep tick that spent its claim on Retry-After sleeps inside processEntry comes back to.
  state.updateManyCounts = [1, 0]

  const { processPendingXeroSync } = await processor()
  const result = await processPendingXeroSync()

  assert.deepEqual(state.posted, [],
    'the document must NOT be sent: another worker holds this row and is posting it, so this would be the second one')
  assert.equal(result.skipped, 1)
  assert.equal(result.succeeded, 0)
  assert.equal(state.transactionAttempts, 0, 'and nothing was persisted for a post that never happened')
  const warning = state.activity.find((a) => a.action === 'xero_sync_claim_lost_before_post')
  assert.ok(warning, 'the lost claim is recorded, not swallowed')
  assert.match(warning.description ?? '', /posting would have created a second document/)
})

test('o3d-jit6 r2#1: an UNBALANCED journal writes no dispatch marker — the sweep refuses it before the mint', async () => {
  // CODEX ROUND 2, FINDING 1, driven through the real `processEntry`.
  //
  // The manual-journal branch mints a durable "a create for this row is on the wire" record inside
  // the claim fence, because that record is the only thing that survives a commit failure after a
  // successful post. `pushManualJournal` then refused an unbalanced journal WITHOUT CALLING XERO —
  // past the fence. The marker stood over a post nobody made, and every later attempt on this row
  // read it and refused: "IMS already dispatched a create ... and never recorded a document id".
  //
  // The assertion is on the WRITES, not on the error, because the error is the same either way. A
  // fence that mints appends `createDispatchedAt` + `createDispatchIdempotencyKey` to its claim
  // renewal — one `updateMany`, by construction (see the r1#2 structural test) — so their absence
  // from every statement this sweep made IS "no marker was written".
  reset()
  process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = 'false'
  state.pending = [{
    id: 'log-j1',
    connector: 'xero',
    type: 'COGS_JOURNAL',
    status: 'PENDING',
    referenceType: 'Shipment',
    referenceId: 'ship-1',
    externalTransactionId: null,
    retryCount: 0,
    errorMessage: null,
    processingStartedAt: null,
    createDispatchedAt: null,
    createDispatchIdempotencyKey: null,
    payload: {
      date: '2026-08-20',
      reference: 'COGS ship-1',
      narration: 'COGS for ship-1',
      // Debits £40, credits £25. Xero is never asked about this journal — and neither is the
      // database, which is the property under test.
      lines: [
        { accountCode: '310', description: 'COGS', debit: 40 },
        { accountCode: '630', description: 'Inventory', credit: 25 },
      ],
    },
  }]
  state.updateManyCounts = [1, 1]

  const { processPendingXeroSync } = await processor()
  const result = await processPendingXeroSync()

  assert.equal(result.succeeded, 0, 'an unbalanced journal is refused, as it always was')
  for (const { data } of state.updateMany) {
    assert.ok(!('createDispatchedAt' in data),
      'NO STATEMENT may record a dispatch for a create that stopped before the socket')
    assert.ok(!('createDispatchIdempotencyKey' in data))
  }
  // And the refusal is the journal's own, not the dispatch fence's — the row can be re-queued with
  // corrected lines and post normally, which a marker would have made impossible for ever.
  assert.equal(state.activity.some((a) => a.action === 'xero_sync_dispatch_unrecorded'), false)
})

test('control: with the claim still held, the sweep posts exactly once', async () => {
  reset()
  process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = 'false'
  state.pending = [pendingSalesInvoice()]
  state.updateManyCounts = [1, 1]

  const { processPendingXeroSync } = await processor()
  const result = await processPendingXeroSync()

  assert.deepEqual(state.posted, ['INV-1'], 'the ordinary path must be untouched by the guard')
  assert.equal(result.skipped, 0)
  assert.equal(state.activity.some((a) => a.action === 'xero_sync_claim_lost_before_post'), false)
})
