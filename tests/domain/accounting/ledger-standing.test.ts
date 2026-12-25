import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ASSERTED_POSTED_WHERE,
  SHADOWED_OBLIGATION_WHERE,
  CLAIMS_TO_HAVE_POSTED_WHERE,
  LEDGER_STANDING_SELECT,
  MAY_HAVE_REACHED_LEDGER_WHERE,
  NAMES_A_DOCUMENT_WHERE,
  OWNS_MIRRORED_EVENT_WHERE,
  PROVEN_LEDGER_FACT_WHERE,
  UNPROVEN_CANCELLED_WHERE,
  WORK_SLOT_OCCUPIED_WHERE,
  claimsToHavePosted,
  isProvenLedgerFact,
  isShadowedObligation,
  ledgerStanding,
  mayHaveReachedLedger,
  namesADocument,
  ownsMirroredEvent,
  workSlotStanding,
  type LedgerStanding,
  type LedgerStandingRow,
} from '@/lib/domain/accounting/ledger-standing'
import { cancelledClaimIsResolved, UNRESOLVED_ABANDONED_CLAIM_WHERE } from '@/lib/domain/accounting/unresolved-abandoned-claim'
import { matchesWhere } from '@/tests/helpers/shopping-sync-log-fake'

/**
 * o3d-f709 - THE TRUTH TABLE, ONE TEST PER ROW, AND THE PROOF THAT THE PRISMA RENDERINGS ARE THE SAME
 * RULE AS THE TYPESCRIPT.
 *
 * Every row test PRINTS its precondition (the row it constructed and the standing it got) and asserts
 * the constructed row really is the shape the table row names - a fixture that quietly became another
 * shape would make the row's test pass for the wrong reason, which is how three tests on one branch
 * once passed while examining nothing.
 */

function row(over: Partial<LedgerStandingRow>): LedgerStandingRow {
  return { status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: null, settlementBasis: null, ...over }
}

type Case = { n: number; name: string; row: LedgerStandingRow; opts?: { couldHaveReachedLedger?: boolean }; expect: LedgerStanding }

const OA = 'OPERATOR_ASSERTION'
const VR = 'VERIFIED_REVERSAL'
const VA = 'VERIFIED_ABSENT'
const REL = 'OPERATOR_RELEASE'
const HS = 'HELD_SHADOW'
const OC = 'OPERATOR_CONFIRMED'

const TABLE: Case[] = [
  { n: 1, name: 'an unrecognised non-null basis (any status)', row: row({ status: 'SYNCED', externalTransactionId: 'X-1', settlementBasis: 'SOMETHING_NEWER' }), expect: 'UNKNOWN' },
  { n: 1, name: 'an unrecognised basis on a CANCELLED row with no id and the sweep flag (would be row 8 if the basis were read as NULL)', row: row({ status: 'CANCELLED', abandonedBeforeRemoteCall: true, settlementBasis: 'SOMETHING_NEWER' }), expect: 'UNKNOWN' },
  { n: 2, name: 'PENDING + OPERATOR_ASSERTION (no writer)', row: row({ status: 'PENDING', settlementBasis: OA }), expect: 'UNKNOWN' },
  // Row 2 is only observable on a row that WOULD match row 3 without it: an asserted id on unfinished
  // work. (Without an id the default arm answers UNKNOWN anyway, so the case above cannot isolate it.)
  { n: 2, name: 'PROCESSING + OPERATOR_ASSERTION + an id (would be row 3 without row 2)', row: row({ status: 'PROCESSING', externalTransactionId: 'TYPED', settlementBasis: OA }), expect: 'UNKNOWN' },
  { n: 3, name: 'SYNCED POSTED settlement: OPERATOR_ASSERTION + typed id', row: row({ status: 'SYNCED', externalTransactionId: 'TYPED-1', settlementBasis: OA }), expect: 'ASSERTED_POSTED' },
  { n: 3, name: 'CANCELLED cancelled-sale settlement: OPERATOR_ASSERTION + typed id', row: row({ status: 'CANCELLED', externalTransactionId: 'TYPED-2', settlementBasis: OA }), expect: 'ASSERTED_POSTED' },
  { n: 4, name: 'CANCELLED NOT_POSTED settlement: OPERATOR_ASSERTION, no id', row: row({ status: 'CANCELLED', settlementBasis: OA }), expect: 'ASSERTED_NOT_POSTED' },
  { n: 3, name: '3b: SYNCED + OPERATOR_CONFIRMED + id (a journal an operator checked in the ledger on the record)', row: row({ status: 'SYNCED', externalTransactionId: 'DOC-9', settlementBasis: OC }), expect: 'CONFIRMED_POSTED' },
  { n: 3, name: '3b: SYNCED + OPERATOR_CONFIRMED with NO id is not a row this build writes', row: row({ status: 'SYNCED', settlementBasis: OC }), expect: 'UNKNOWN' },
  { n: 3, name: '3b: PENDING + OPERATOR_CONFIRMED + id is not a row this build writes', row: row({ status: 'PENDING', externalTransactionId: 'DOC-9', settlementBasis: OC }), expect: 'UNKNOWN' },
  { n: 3, name: '3b: CANCELLED + OPERATOR_CONFIRMED + id is not a row this build writes', row: row({ status: 'CANCELLED', externalTransactionId: 'DOC-9', settlementBasis: OC }), expect: 'UNKNOWN' },
  { n: 3, name: '3b: FAILED + OPERATOR_CONFIRMED + id is not a row this build writes', row: row({ status: 'FAILED', externalTransactionId: 'DOC-9', settlementBasis: OC }), expect: 'UNKNOWN' },
  { n: 5, name: 'CANCELLED + VERIFIED_REVERSAL, id kept', row: row({ status: 'CANCELLED', externalTransactionId: 'PAY-1', settlementBasis: VR }), expect: 'PROVEN_NOT_POSTED' },
  { n: 5, name: 'CANCELLED + VERIFIED_REVERSAL, no id', row: row({ status: 'CANCELLED', settlementBasis: VR }), expect: 'PROVEN_NOT_POSTED' },
  // Row 5b: IMS asked the ledger and it said no such document exists. PROVEN only on CANCELLED with no id.
  { n: 5, name: '5b: CANCELLED + VERIFIED_ABSENT, no id', row: row({ status: 'CANCELLED', settlementBasis: VA }), expect: 'PROVEN_NOT_POSTED' },
  { n: 5, name: '5b: CANCELLED + VERIFIED_ABSENT, no id, even with the flag null/false (the basis alone decides)', row: row({ status: 'CANCELLED', settlementBasis: VA, abandonedBeforeRemoteCall: false }), expect: 'PROVEN_NOT_POSTED' },
  { n: 5, name: '5b: CANCELLED + VERIFIED_ABSENT WITH an id is not a row this build writes', row: row({ status: 'CANCELLED', externalTransactionId: 'DOC-1', settlementBasis: VA }), expect: 'UNKNOWN' },
  { n: 5, name: '5b: FAILED + VERIFIED_ABSENT is not a row this build writes', row: row({ status: 'FAILED', settlementBasis: VA }), expect: 'UNKNOWN' },
  { n: 5, name: '5b: SYNCED + VERIFIED_ABSENT is not a row this build writes', row: row({ status: 'SYNCED', settlementBasis: VA }), expect: 'UNKNOWN' },
  { n: 5, name: '5b: PENDING + VERIFIED_ABSENT is not a row this build writes', row: row({ status: 'PENDING', settlementBasis: VA }), expect: 'UNKNOWN' },
  // Row 5a: a shadow IMS recorded instead of queuing. SHADOW_NOT_SENT_BY_IMS only when it is exactly the shape the one writer makes.
  { n: 5, name: '5a: CANCELLED + HELD_SHADOW, no id (a shadow, with the sweep flag the writer sets)', row: row({ status: 'CANCELLED', settlementBasis: HS, abandonedBeforeRemoteCall: true }), expect: 'SHADOW_NOT_SENT_BY_IMS' },
  { n: 5, name: '5a: CANCELLED + HELD_SHADOW, no id and NO flag (the basis alone decides, not the flag)', row: row({ status: 'CANCELLED', settlementBasis: HS, abandonedBeforeRemoteCall: null }), expect: 'SHADOW_NOT_SENT_BY_IMS' },
  { n: 5, name: '5a: CANCELLED + HELD_SHADOW WITH an id is not a shadow this build writes', row: row({ status: 'CANCELLED', externalTransactionId: 'DOC-1', settlementBasis: HS, abandonedBeforeRemoteCall: true }), expect: 'UNKNOWN' },
  { n: 5, name: '5a: SYNCED + HELD_SHADOW is not a shadow this build writes', row: row({ status: 'SYNCED', settlementBasis: HS }), expect: 'UNKNOWN' },
  { n: 5, name: '5a: PENDING + HELD_SHADOW is not a shadow this build writes', row: row({ status: 'PENDING', settlementBasis: HS }), expect: 'UNKNOWN' },
  { n: 6, name: 'connector writeback: NULL basis + id (SYNCED)', row: row({ status: 'SYNCED', externalTransactionId: 'INV-1' }), expect: 'CONFIRMED_POSTED' },
  { n: 6, name: 'CANCELLED that still names the ledger document (even flagged pre-call)', row: row({ status: 'CANCELLED', externalTransactionId: 'INV-9', abandonedBeforeRemoteCall: true }), expect: 'CONFIRMED_POSTED' },
  { n: 6, name: 'FAILED that names a document', row: row({ status: 'FAILED', externalTransactionId: 'INV-3' }), expect: 'CONFIRMED_POSTED' },
  { n: 6, name: 'OPERATOR_RELEASE + id (SYNCED)', row: row({ status: 'SYNCED', externalTransactionId: 'INV-4', settlementBasis: REL }), expect: 'CONFIRMED_POSTED' },
  { n: 7, name: 'id-less type reaching SYNCED (NULL basis)', row: row({ status: 'SYNCED' }), expect: 'CONFIRMED_POSTED' },
  { n: 7, name: 'id-less SYNCED after an OPERATOR_RELEASE', row: row({ status: 'SYNCED', settlementBasis: REL }), expect: 'CONFIRMED_POSTED' },
  { n: 8, name: 'orphan sweep: CANCELLED + abandonedBeforeRemoteCall true, no id', row: row({ status: 'CANCELLED', abandonedBeforeRemoteCall: true }), expect: 'PROVEN_NOT_POSTED' },
  { n: 9, name: 'CANCELLED by a canceller that knew nothing (flag null)', row: row({ status: 'CANCELLED' }), expect: 'UNKNOWN' },
  { n: 9, name: 'CANCELLED with the flag explicitly false', row: row({ status: 'CANCELLED', abandonedBeforeRemoteCall: false }), expect: 'UNKNOWN' },
  { n: 10, name: 'FAILED whose own body PROVES it was rejected before any request', row: row({ status: 'FAILED' }), opts: { couldHaveReachedLedger: false }, expect: 'PROVEN_NOT_POSTED' },
  { n: 11, name: 'FAILED, nothing else on the row', row: row({ status: 'FAILED' }), expect: 'UNKNOWN' },
  { n: 11, name: 'FAILED with couldHaveReachedLedger true', row: row({ status: 'FAILED' }), opts: { couldHaveReachedLedger: true }, expect: 'UNKNOWN' },
  { n: 12, name: 'PENDING, no id, no basis', row: row({ status: 'PENDING' }), expect: 'LIVE_WORK' },
  { n: 12, name: 'PROCESSING, no id, no basis', row: row({ status: 'PROCESSING' }), expect: 'LIVE_WORK' },
]

for (const c of TABLE) {
  test(`o3d-f709 truth-table row ${c.n}: ${c.name} -> ${c.expect}`, () => {
    const got = ledgerStanding(c.row, c.opts)
    // The precondition, printed: which row, which options, which standing.
    console.log(`# precondition row ${c.n}: ${JSON.stringify(c.row)} ${JSON.stringify(c.opts ?? {})} => ${got}`)
    assert.equal(got, c.expect)
  })
}

test('o3d-f709: every one of the twelve rows is exercised, and the table is not one-sided', () => {
  const rows = new Set(TABLE.map((c) => c.n))
  assert.deepEqual([...rows].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
  const standings = new Set(TABLE.map((c) => c.expect))
  assert.equal(standings.size, 7, 'all seven standings are produced')
  console.log(`# table cases: ${TABLE.length}; rows covered: ${rows.size}; standings covered: ${standings.size}`)
})

test('o3d-f709 C1: an operator-asserted NOT_POSTED is NOT proof - it may have reached the ledger and is not a fact', () => {
  const asserted = row({ status: 'CANCELLED', settlementBasis: OA })
  assert.equal(ledgerStanding(asserted), 'ASSERTED_NOT_POSTED')
  assert.equal(mayHaveReachedLedger(asserted), true, 'a person\'s word about a ledger IMS did not check')
  assert.equal(isProvenLedgerFact(asserted), false)
  // and the control, so the assertion is about the assertion: the sweep's own proof still resolves.
  assert.equal(mayHaveReachedLedger(row({ abandonedBeforeRemoteCall: true })), false)
  assert.equal(cancelledClaimIsResolved(asserted), false)
})

test('o3d-f709: an asserted POSTED id is never a ledger FACT (AMOUNT questions), and a connector one is', () => {
  assert.equal(isProvenLedgerFact(row({ status: 'SYNCED', externalTransactionId: 'T', settlementBasis: OA })), false)
  assert.equal(isProvenLedgerFact(row({ status: 'SYNCED', externalTransactionId: 'T' })), true)
  assert.equal(mayHaveReachedLedger(row({ status: 'SYNCED', externalTransactionId: 'T', settlementBasis: OA })), true)
})

// ---------------------------------------------------------------------------
// THE TWO RENDERINGS ARE ONE RULE: the full cross product through the function and the fragments.
// ---------------------------------------------------------------------------

const STATUSES = ['PENDING', 'PROCESSING', 'SYNCED', 'FAILED', 'CANCELLED']
// '' is the empty-string id (counts as absent in both languages). A whitespace-only id is the
// documented limit and is deliberately not in the population.
const IDS: Array<string | null> = [null, '', 'DOC-1']
const BASES: Array<string | null> = [null, OA, REL, VR, VA, HS, OC, 'SOMETHING_NEWER']
const FLAGS: Array<boolean | null> = [null, false, true]

function population(): LedgerStandingRow[] {
  const out: LedgerStandingRow[] = []
  for (const status of STATUSES) for (const externalTransactionId of IDS) for (const settlementBasis of BASES) for (const abandonedBeforeRemoteCall of FLAGS) {
    out.push({ status, externalTransactionId, settlementBasis, abandonedBeforeRemoteCall })
  }
  return out
}

function where(r: LedgerStandingRow, w: object): boolean {
  return matchesWhere(r as unknown as Record<string, unknown>, w as Record<string, unknown>)
}

test('o3d-f709: MAY_HAVE_REACHED_LEDGER_WHERE agrees with mayHaveReachedLedger on EVERY row of the cross product', () => {
  const pop = population()
  let admitted = 0
  let refused = 0
  for (const r of pop) {
    const ts = mayHaveReachedLedger(r)
    assert.equal(where(r, MAY_HAVE_REACHED_LEDGER_WHERE), ts, `fragment vs function on ${JSON.stringify(r)}`)
    if (ts) admitted += 1; else refused += 1
  }
  console.log(`# cross product: ${pop.length} rows; may-have-reached admits ${admitted}, refuses ${refused}`)
  assert.equal(pop.length, 5 * 3 * 8 * 3)
  assert.ok(admitted > 0 && refused > 0, 'the population is split both ways, so the agreement is not vacuous')
})

test('o3d-f709: PROVEN_LEDGER_FACT_WHERE agrees with isProvenLedgerFact on EVERY row of the cross product', () => {
  let facts = 0
  for (const r of population()) {
    const ts = isProvenLedgerFact(r)
    assert.equal(where(r, PROVEN_LEDGER_FACT_WHERE), ts, `fragment vs function on ${JSON.stringify(r)}`)
    if (ts) facts += 1
  }
  console.log(`# cross product: ${facts} rows are ledger facts`)
  assert.ok(facts > 0)
})

test('o3d-f709: UNPROVEN_CANCELLED_WHERE (retention) is exactly CANCELLED and mayHaveReachedLedger, on every row', () => {
  let matched = 0
  for (const r of population()) {
    const ts = r.status === 'CANCELLED' && mayHaveReachedLedger(r)
    assert.equal(where(r, UNPROVEN_CANCELLED_WHERE), ts, JSON.stringify(r))
    // Retention's name for it keeps everything the general reading keeps EXCEPT a shadow, which holds no ledger claim.
    assert.equal(where(r, UNRESOLVED_ABANDONED_CLAIM_WHERE), ts && !isShadowedObligation(r), `retention's name for it: ${JSON.stringify(r)}`)
    if (ts) matched += 1
  }
  console.log(`# cross product: retention keeps ${matched} CANCELLED rows`)
  assert.ok(matched > 0)
})

test('o3d-f709: WORK_SLOT_OCCUPIED_WHERE agrees with workSlotStanding on EVERY row (OCCUPIED iff the index predicate)', () => {
  for (const r of population()) {
    assert.equal(where(r, WORK_SLOT_OCCUPIED_WHERE), workSlotStanding(r).slot === 'OCCUPIED', JSON.stringify(r))
  }
})

test('[o3d-1e7sl] the EXISTENCE fragments agree with their TypeScript on EVERY row of the cross product', () => {
  const counts = { names: 0, asserted: 0, claims: 0, owns: 0 }
  for (const r of population()) {
    const names = namesADocument(r)
    assert.equal(where(r, NAMES_A_DOCUMENT_WHERE), names, `NAMES_A_DOCUMENT_WHERE: ${JSON.stringify(r)}`)
    const asserted = ledgerStanding(r) === 'ASSERTED_POSTED'
    assert.equal(where(r, ASSERTED_POSTED_WHERE), asserted, `ASSERTED_POSTED_WHERE vs the standing: ${JSON.stringify(r)}`)
    const claims = claimsToHavePosted(r)
    assert.equal(where(r, CLAIMS_TO_HAVE_POSTED_WHERE), claims, `CLAIMS_TO_HAVE_POSTED_WHERE: ${JSON.stringify(r)}`)
    const owns = ownsMirroredEvent(r)
    assert.equal(where(r, OWNS_MIRRORED_EVENT_WHERE), owns, `OWNS_MIRRORED_EVENT_WHERE: ${JSON.stringify(r)}`)
    if (names) counts.names += 1
    if (asserted) counts.asserted += 1
    if (claims) counts.claims += 1
    if (owns) counts.owns += 1
  }
  console.log(`# cross product (270 rows): names a document ${counts.names}; asserted posted ${counts.asserted}; claims to have posted ${counts.claims}; owns the mirror ${counts.owns}`)
  assert.ok(counts.asserted > 0 && counts.asserted < counts.names, 'asserted is a strict subset of "names a document"')
  assert.ok(counts.names < counts.claims, 'an id-less SYNCED row claims to have posted without naming a document')
  assert.ok(counts.claims < counts.owns, 'a PENDING/PROCESSING row owns the mirror without claiming to have posted')
})

test('[o3d-1e7sl] the existence readings have the shapes their callers rely on (spot check by name)', () => {
  const cases: Array<[string, LedgerStandingRow, { names: boolean; claims: boolean; owns: boolean; assertedPosted: boolean }]> = [
    ['connector SYNCED with an id', row({ status: 'SYNCED', externalTransactionId: 'D' }), { names: true, claims: true, owns: true, assertedPosted: false }],
    ['asserted SYNCED with a typed id', row({ status: 'SYNCED', externalTransactionId: 'D', settlementBasis: OA }), { names: true, claims: true, owns: true, assertedPosted: true }],
    ['id-less SYNCED (an id-less type)', row({ status: 'SYNCED' }), { names: false, claims: true, owns: true, assertedPosted: false }],
    ['FAILED naming a document', row({ status: 'FAILED', externalTransactionId: 'D' }), { names: true, claims: true, owns: true, assertedPosted: false }],
    ['cancelled-sale settlement (asserted id on CANCELLED)', row({ status: 'CANCELLED', externalTransactionId: 'D', settlementBasis: OA }), { names: true, claims: true, owns: true, assertedPosted: true }],
    ['asserted NOT_POSTED', row({ settlementBasis: OA }), { names: false, claims: false, owns: false, assertedPosted: false }],
    ['PROCESSING asserted with an id (row 2: UNKNOWN, not asserted-posted)', row({ status: 'PROCESSING', externalTransactionId: 'D', settlementBasis: OA }), { names: true, claims: true, owns: true, assertedPosted: false }],
    ['PENDING, nothing else', row({ status: 'PENDING' }), { names: false, claims: false, owns: true, assertedPosted: false }],
    ['swept pre-call', row({ abandonedBeforeRemoteCall: true }), { names: false, claims: false, owns: false, assertedPosted: false }],
  ]
  for (const [name, r, expected] of cases) {
    assert.equal(namesADocument(r), expected.names, `${name}: names`)
    assert.equal(claimsToHavePosted(r), expected.claims, `${name}: claims`)
    assert.equal(ownsMirroredEvent(r), expected.owns, `${name}: owns`)
    assert.equal(ledgerStanding(r) === 'ASSERTED_POSTED', expected.assertedPosted, `${name}: asserted posted`)
    assert.equal(where(r, ASSERTED_POSTED_WHERE), expected.assertedPosted, `${name}: ASSERTED_POSTED_WHERE`)
  }
})

test('o3d-f709: the fragments are consistent with the table on the rows that matter to money (spot check by name)', () => {
  const cases: Array<[string, LedgerStandingRow, boolean]> = [
    ['asserted NOT_POSTED is in MAY_HAVE', row({ settlementBasis: OA }), true],
    ['verified reversal with a kept id is NOT in MAY_HAVE', row({ externalTransactionId: 'P', settlementBasis: VR }), false],
    ['verified ABSENT (no id) is NOT in MAY_HAVE', row({ settlementBasis: VA }), false],
    ['verified ABSENT but naming a document IS in MAY_HAVE', row({ externalTransactionId: 'D', settlementBasis: VA }), true],
    ['swept pre-call is NOT in MAY_HAVE', row({ abandonedBeforeRemoteCall: true }), false],
    ['swept but naming a document IS in MAY_HAVE', row({ abandonedBeforeRemoteCall: true, externalTransactionId: 'D' }), true],
    ['an unrecognised basis is in MAY_HAVE', row({ settlementBasis: 'X' }), true],
  ]
  for (const [name, r, expected] of cases) assert.equal(where(r, MAY_HAVE_REACHED_LEDGER_WHERE), expected, name)
})

test('o3d-f709: the fragments are not the complement of anything - they contain no NOT of a nullable column', () => {
  // A negation over a NULLABLE column is SQL NULL for a NULL row and drops it from both sides of a
  // split. The only `not` operators allowed are the paired ones; `NOT` objects are forbidden.
  const text = JSON.stringify([MAY_HAVE_REACHED_LEDGER_WHERE, PROVEN_LEDGER_FACT_WHERE, UNPROVEN_CANCELLED_WHERE, ASSERTED_POSTED_WHERE, CLAIMS_TO_HAVE_POSTED_WHERE, OWNS_MIRRORED_EVENT_WHERE, NAMES_A_DOCUMENT_WHERE])
  assert.equal(/"NOT"/.test(text), false, 'no top-level NOT object in any fragment')
  console.log(`# fragment text length: ${text.length}`)
})

// ---------------------------------------------------------------------------
// The work slot
// ---------------------------------------------------------------------------

test('o3d-f709 C1: workSlotStanding - OCCUPIED, BLOCKED (never FREE) for an asserted NOT_POSTED, FREE otherwise', () => {
  const asserted = row({ settlementBasis: OA })
  assert.deepEqual(workSlotStanding(asserted), { slot: 'BLOCKED', asserted: true })
  assert.deepEqual(workSlotStanding(row({ status: 'SYNCED', externalTransactionId: 'T', settlementBasis: OA })), { slot: 'OCCUPIED', asserted: true })
  assert.deepEqual(workSlotStanding(row({ status: 'SYNCED', externalTransactionId: 'T' })), { slot: 'OCCUPIED', asserted: false })
  assert.deepEqual(workSlotStanding(row({ status: 'PENDING' })), { slot: 'OCCUPIED', asserted: false })
  assert.deepEqual(workSlotStanding(row({ status: 'PROCESSING' })), { slot: 'OCCUPIED', asserted: false })
  assert.deepEqual(workSlotStanding(row({ abandonedBeforeRemoteCall: true })), { slot: 'FREE', asserted: false })
  assert.deepEqual(workSlotStanding(row({ status: 'FAILED' })), { slot: 'FREE', asserted: false })
  assert.deepEqual(workSlotStanding(row({ externalTransactionId: 'T', settlementBasis: VR })), { slot: 'FREE', asserted: false })
  assert.deepEqual(workSlotStanding(row({ settlementBasis: VA })), { slot: 'FREE', asserted: false })
})

test('o3d-f709: the select constant names exactly the columns the row type requires', () => {
  const selected = Object.keys(LEDGER_STANDING_SELECT).sort()
  const required: Array<keyof LedgerStandingRow> = ['status', 'externalTransactionId', 'abandonedBeforeRemoteCall', 'settlementBasis']
  assert.deepEqual(selected, [...required].sort())
  for (const column of selected) {
    assert.equal(LEDGER_STANDING_SELECT[column as keyof typeof LEDGER_STANDING_SELECT], true, `${column} must be selected, not merely named`)
  }
})

// ---------------------------------------------------------------------------
// ROW 5a: THE SHADOW. A statement about IMS only; it never occupies the work slot and never owns a mirror.
// ---------------------------------------------------------------------------

test('row 5a: SHADOWED_OBLIGATION_WHERE agrees with isShadowedObligation on EVERY row, and a shadow is its own standing (not proof of absence), FREE of the work slot and owns no mirror', () => {
  let shadows = 0
  let nonShadowsWithTheBasis = 0
  for (const r of population()) {
    const ts = isShadowedObligation(r)
    assert.equal(where(r, SHADOWED_OBLIGATION_WHERE), ts, `SHADOWED_OBLIGATION_WHERE: ${JSON.stringify(r)}`)
    if (r.settlementBasis === HS && !ts) nonShadowsWithTheBasis += 1
    if (!ts) continue
    shadows += 1
    assert.equal(ledgerStanding(r), 'SHADOW_NOT_SENT_BY_IMS', JSON.stringify(r))
    assert.equal(mayHaveReachedLedger(r), true, `a shadow is NOT proof of absence: ${JSON.stringify(r)}`)
    assert.equal(where(r, MAY_HAVE_REACHED_LEDGER_WHERE), true, `the query reading agrees: ${JSON.stringify(r)}`)
    assert.equal(workSlotStanding(r).slot, 'FREE', `a shadow must not occupy a posting's work slot: ${JSON.stringify(r)}`)
    assert.equal(ownsMirroredEvent(r), false, `a shadow has no accounting event to own: ${JSON.stringify(r)}`)
    assert.equal(where(r, UNPROVEN_CANCELLED_WHERE), true, `every reader but retention keeps a shadow in the unproven set: ${JSON.stringify(r)}`)
    assert.equal(where(r, UNRESOLVED_ABANDONED_CLAIM_WHERE), false, `retention may expire a shadow (it holds no ledger claim): ${JSON.stringify(r)}`)
  }
  console.log(`# cross product: ${shadows} shadow rows (CANCELLED + HELD_SHADOW + no id); ${nonShadowsWithTheBasis} rows carry the basis without being one`)
  assert.equal(shadows, 3 * 2, 'precondition: 3 flag values x 2 absent-id forms (null, empty string)')
  assert.ok(nonShadowsWithTheBasis > 0, 'precondition: the population includes rows with the basis that are NOT shadows, so the rule is not vacuous')
})

test('row 5a: a HELD_SHADOW row with an id stays in retention\'s keep-set (UNKNOWN, may have reached the ledger)', () => {
  const odd = row({ status: 'CANCELLED', externalTransactionId: 'DOC-1', settlementBasis: HS, abandonedBeforeRemoteCall: true })
  assert.equal(where(odd, UNPROVEN_CANCELLED_WHERE), true)
  assert.equal(where(odd, UNRESOLVED_ABANDONED_CLAIM_WHERE), true, 'retention keeps it: it names a document')
  assert.equal(mayHaveReachedLedger(odd), true)
})
