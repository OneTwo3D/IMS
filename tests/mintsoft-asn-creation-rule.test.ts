import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  compareMintsoftAsnAgainstExpectation,
  describeMintsoftAsnDifference,
  isProofThatMintsoftAsnIsNotThisOne,
  readMintsoftAsnMapState,
  requireMintsoftAsnCreationVerdict,
  MINTSOFT_ASN_DIFFERENCE_KINDS,
  type MintsoftAsnDifference,
  type MintsoftAsnExpectation,
  type MintsoftAsnMapState,
} from '@/lib/connectors/mintsoft/api/asn-creation-rule'
import { foreignMarksThatApplyTo } from '@/lib/connectors/mintsoft/api/asn-creation-rule'
import { normalizeMintsoftAsnListRowForRecovery } from '@/lib/connectors/mintsoft/api/client'
import { decideMintsoftAsnCreation } from '@/lib/connectors/mintsoft/api/asn-recovery'
import type { WmsAsnRef } from '@/lib/connectors/wms/types'

/**
 * o3d-bhvu ROUND 6: THE RULE, IN ONE PLACE, AND WHAT CANNOT BYPASS IT.
 *
 * Six review rounds each found the same class of defect in a different branch: an unreadable, unprovable or
 * merely DIFFERENT remote state read as permission to create an ASN at a live warehouse. The rule is now
 * asserted once, in lib/connectors/mintsoft/api/asn-creation-rule.ts:
 *
 *   a create proceeds ONLY on a positive proof of absence — every candidate ruled out by
 *   `isProofThatMintsoftAsnIsNotThisOne` — and every other outcome refuses by name, naming the ASN id.
 *
 * This file pins the rule itself (which differences are proof, and that every difference the comparison can
 * actually produce is in that table) and pins that nothing else decides: the duplicate matcher and the
 * post-create read-back are the only two consumers, and neither can answer "create one" on its own.
 */

const EXPECTATION: MintsoftAsnExpectation = {
  reference: 'PO-1',
  externalWarehouseId: '6',
  lines: [
    { sourceLineId: 'line-a', expectedQty: 10 },
    { sourceLineId: 'line-b', expectedQty: 2.5 },
  ],
}

type Item = { ID?: number | string | null; SourceLineId?: unknown; QuantityExpected?: unknown; ProductId?: unknown }
function row(poReference: string, warehouseId: number, items: Item[]): WmsAsnRef {
  return normalizeMintsoftAsnListRowForRecovery({ ID: 900, POReference: poReference, WarehouseId: warehouseId, Items: items })
}
const OURS: Item[] = [{ ID: 1, SourceLineId: 'line-a', QuantityExpected: 10 }, { ID: 2, SourceLineId: 'line-b', QuantityExpected: 2.5 }]

/** One live-shaped row per difference kind, so the tables below are about states that really occur. */
const UNKEYED_ROW = row('PO-1', 6, [OURS[0]!, { ID: 2, SourceLineId: null, QuantityExpected: 2.5 }])
const PURE_UNKEYED_ROW = row('PO-1', 6, [{ ID: 1, SourceLineId: null, QuantityExpected: 4 }, { ID: 2, QuantityExpected: 1 }])
const FOREIGN_900: ReadonlySet<string> = new Set(['900'])
const CASES: ReadonlyArray<{ kind: MintsoftAsnDifference['kind']; asn: WmsAsnRef; foreign?: ReadonlySet<string> }> = [
  { kind: 'same', asn: row('PO-1', 6, OURS) },
  { kind: 'reference', asn: row('PO-2', 6, OURS) },
  { kind: 'lineIdentityUnreadable', asn: UNKEYED_ROW },
  { kind: 'operatorMarkedForeign', asn: PURE_UNKEYED_ROW, foreign: FOREIGN_900 },
  { kind: 'linesUnrelated', asn: row('PO-1', 6, [{ ID: 1, SourceLineId: 'line-y', QuantityExpected: 10 }, { ID: 2, SourceLineId: 'line-z', QuantityExpected: 2.5 }]) },
  { kind: 'linesOverlap', asn: row('PO-1', 6, [OURS[0]!, { ID: 2, SourceLineId: 'line-z', QuantityExpected: 2.5 }]) },
  { kind: 'quantityUnreadable', asn: row('PO-1', 6, [OURS[0]!, { ID: 2, SourceLineId: 'line-b', QuantityExpected: 'two and a half' }]) },
  { kind: 'quantity', asn: row('PO-1', 6, [{ ID: 1, SourceLineId: 'line-a', QuantityExpected: 12 }, OURS[1]!]) },
  { kind: 'quantityRounded', asn: row('PO-1', 6, [OURS[0]!, { ID: 2, SourceLineId: 'line-b', QuantityExpected: 3 }]) },
  { kind: 'warehouse', asn: row('PO-1', 5, OURS) },
]

test('every difference kind the union declares is one the comparison can actually reach', () => {
  const reached = CASES.map(({ asn, kind, foreign }) => {
    const difference = compareMintsoftAsnAgainstExpectation(asn, EXPECTATION, foreign)
    assert.equal(difference.kind, kind, `the ${kind} row compares as ${difference.kind}`)
    return difference.kind
  })
  // UNIVERSAL, not existential: every declared kind must appear, so a kind nobody can produce cannot sit in
  // the proof table unnoticed, and a kind added later without a case here fails.
  assert.deepEqual([...MINTSOFT_ASN_DIFFERENCE_KINDS].sort(), [...reached].sort())
  assert.equal(new Set(reached).size, MINTSOFT_ASN_DIFFERENCE_KINDS.length, 'and each case reaches a different kind')
})

/**
 * ROUND 7, CODEX HIGH: THE PROOF TABLE IS NOW A TABLE OF TWO INPUTS, AND ALL OF IT IS PINNED HERE.
 *
 * A proof of absence needs two different things (the file header states them): that this remote ASN is a
 * DIFFERENT CONSIGNMENT from the one about to be created, which only readable content that differs can show,
 * and that it is not the ASN a lost create left behind, which ONLY `wms_asn_maps` can show — a lost response
 * is by definition an ASN IMS never recorded. Exactly two kinds have the first and need the second.
 *
 * Every cell is asserted, so flipping any one of them goes red: there is no "the interesting ones" subset.
 */
const MAP_STATES = ['mapped', 'unmapped', 'unknown'] as const satisfies ReadonlyArray<MintsoftAsnMapState>

test('proof of absence: the WHOLE table of difference kind x what IMS has already mapped', () => {
  const table = MINTSOFT_ASN_DIFFERENCE_KINDS.map((kind) => {
    const entry = CASES.find((candidate) => candidate.kind === kind)!
    const difference = compareMintsoftAsnAgainstExpectation(entry.asn, EXPECTATION, entry.foreign)
    assert.equal(difference.kind, kind, 'precondition: the row really reaches this kind')
    return [kind, MAP_STATES.map((mapState) => isProofThatMintsoftAsnIsNotThisOne(difference, mapState))] as const
  })
  assert.deepEqual(table.map(([kind, proof]) => [kind, ...proof]), [
    //                              mapped  unmapped  unknown(the map could not be read)
    ['same', false, false, false],
    ['reference', true, true, true],
    ['lineIdentityUnreadable', false, false, false],
    // The operator's ruling needs no map: the action refuses to record an id IMS has mapped, and decideMintsoftAsnCreation ignores a mark on a
    // mapped row (pinned below), so this cell is never reached for one of ours.
    ['operatorMarkedForeign', true, true, true],
    ['linesUnrelated', true, true, true],
    // ROUND 7's fix, in one cell: an overlapping line set is proof of absence ONLY for an ASN IMS has
    // already recorded. Unmapped is the lost-response shape; unknown is a map that could not be read, and
    // unreadable is not permission.
    ['linesOverlap', true, false, false],
    ['quantityUnreadable', false, false, false],
    // Round 6's refusal, with round 7 restoring the legitimate later partial it blocked.
    ['quantity', true, false, false],
    ['quantityRounded', false, false, false],
    ['warehouse', false, false, false],
  ])
  // And the two summaries that matter, derived from the table rather than restated: nothing is proof of
  // absence on an UNREADABLE map that is not already proof without the map at all...
  const withoutTheMap = table.filter(([, proof]) => proof[1] || proof[2]).map(([kind]) => kind)
  assert.deepEqual(withoutTheMap, ['reference', 'operatorMarkedForeign', 'linesUnrelated'])
  // …and the map can only ever ADD to what is proof, never take away.
  for (const [kind, proof] of table) {
    assert.ok(!(proof[1] && !proof[0]), `${kind}: mapped is never less permissive than unmapped`)
    assert.ok(!(proof[2] && !proof[1]), `${kind}: an unreadable map is never more permissive than a read one`)
  }
})

test('mapped-ness is read from the ASN map alone, and an unreadable map is "unknown", never "unmapped"', () => {
  const asn = row('PO-1', 6, OURS)
  assert.equal(asn.externalAsnId, '900', 'precondition: the row carries the id the map is keyed by')
  assert.equal(readMintsoftAsnMapState(asn, { kind: 'readable', mappedExternalAsnIds: new Set(['900']) }), 'mapped')
  assert.equal(readMintsoftAsnMapState(asn, { kind: 'readable', mappedExternalAsnIds: new Set(['901', '902']) }), 'unmapped')
  assert.equal(readMintsoftAsnMapState(asn, { kind: 'readable', mappedExternalAsnIds: new Set() }), 'unmapped')
  assert.equal(readMintsoftAsnMapState(asn, { kind: 'unreadable', detail: 'connection refused' }), 'unknown')
  // An unreadable map does not become "mapped" because some OTHER id was known before it broke.
  assert.equal(readMintsoftAsnMapState(asn, { kind: 'unreadable', detail: 'timeout' }), 'unknown')
})

test('the gate is the only thing that can answer "create one", and it says so for one verdict only', () => {
  const asn = row('PO-1', 6, OURS)
  assert.equal(requireMintsoftAsnCreationVerdict({ kind: 'absenceProven' }), null, 'absence proven, and nothing else, permits a create')
  assert.equal(requireMintsoftAsnCreationVerdict({ kind: 'existingAsn', asn }), asn)
  const refusal = new Error('named refusal')
  assert.throws(() => requireMintsoftAsnCreationVerdict({ kind: 'refused', error: refusal }), (error: unknown) => error === refusal)
})

test('every refusal describes the difference in terms of what was sent', () => {
  for (const { kind, asn } of CASES) {
    if (kind === 'same') continue
    const difference = compareMintsoftAsnAgainstExpectation(asn, EXPECTATION)
    const description = describeMintsoftAsnDifference(difference, EXPECTATION)
    assert.ok(description.length > 20, `${kind} is described`)
    assert.ok(/PO-1|line-|warehouse|item/.test(description), `${kind} names the reference, the line, the warehouse or the item set: ${description}`)
  }
})

/**
 * THE STRUCTURAL PINS. The decision is source-level: the creators are server actions inside database
 * transactions with no unit harness, so what is asserted here is that no OTHER code reaches a verdict.
 * Universal counts and absence checks over whole files, so a stale branch beside a new one fails.
 */
test('nothing outside the rule can conclude that no ASN exists', () => {
  const read = (relative: string) => readFileSync(path.join(process.cwd(), relative), 'utf8')
  const rule = read('lib/connectors/mintsoft/api/asn-creation-rule.ts')
  const recovery = read('lib/connectors/mintsoft/api/asn-recovery.ts')
  const client = read('lib/connectors/mintsoft/api/client.ts')
  const action = read('app/actions/mintsoft-sync.ts')

  // The gate exists once, in the rule, and the create arm is the only `null` it can return.
  assert.equal((rule.match(/export function requireMintsoftAsnCreationVerdict\(/g) ?? []).length, 1)
  assert.equal((rule.match(/case 'absenceProven':/g) ?? []).length, 1)

  // The matcher decides through the gate and has no other exit: no `return null` anywhere in the file.
  assert.equal((recovery.match(/return requireMintsoftAsnCreationVerdict\(/g) ?? []).length, 1)
  assert.equal((recovery.match(/return null/g) ?? []).length, 0, 'a bare "no match" return is how five rounds of this bug were written')
  assert.equal((recovery.match(/kind: 'absenceProven' \}/g) ?? []).length, 1, 'exactly one place concludes absence')
  // …and it reaches every verdict through the shared comparison, never its own field reads.
  assert.equal((recovery.match(/compareMintsoftAsnAgainstExpectation\(/g) ?? []).length, 1)
  // An ABSENCE check, which is universal: the matcher reads no remote field for itself at all, so it cannot
  // grow a second opinion about what a row means beside the shared comparison. (`POReference` and
  // `QuantityExpected` appear in its prose; `.raw` is how either would be READ.)
  assert.equal((recovery.match(/\.raw/g) ?? []).length, 0, 'the matcher no longer reads raw fields itself')
  assert.equal((recovery.match(/readMintsoftAsnItemLineIdentity\(/g) ?? []).length, 0, 'nor re-reads line identities')

  // The post-create read-back goes through the same rule, with no comparison of its own.
  assert.equal((client.match(/requireMintsoftAsnIsTheOneRequested\(/g) ?? []).length, 1)
  const verification = client.slice(client.indexOf('export function requireCreatedMintsoftAsnMatchesRequest('))
  const body = verification.slice(0, verification.indexOf('\n}\n') + 2)
  assert.ok(body.includes('requireMintsoftAsnIsTheOneRequested('), 'it delegates')
  assert.equal((body.match(/if \(/g) ?? []).length, 0, 'and decides nothing itself')
  assert.equal((body.match(/return/g) ?? []).length, 1)

  // No caller of either one keeps a copy of the comparison, and the creators cannot answer "create" for
  // themselves: they have no reference, quantity or warehouse comparison at all.
  for (const [label, source] of [['the action', action], ['the client', client]] as const) {
    assert.equal((source.match(/isProofThatMintsoftAsnIsNotThisOne\(/g) ?? []).length, 0, `${label} does not re-decide what is proof`)
    assert.equal((source.match(/kind: 'absenceProven'/g) ?? []).length, 0, `${label} cannot conclude absence`)
  }
  assert.equal((action.match(/QuantityExpected/g) ?? []).length, 0, 'the action does not compare remote quantities')

  // ROUND 7, HIGH: mapped-ness grants something in exactly TWO cells of the proof table, and only in the
  // rule. A count, so a third `mapState === 'mapped'` added to the table fails here as well as in the table
  // test above; and an absence check on the matcher, so it cannot decide mapped-ness for itself.
  assert.equal((rule.match(/mapState === 'mapped'/g) ?? []).length, 2, 'two kinds consult the ASN map, and no others')
  assert.equal((rule.match(/export function readMintsoftAsnMapState\(/g) ?? []).length, 1)
  assert.equal((recovery.match(/readMintsoftAsnMapState\(/g) ?? []).length, 1, 'the matcher asks once')
  assert.equal((recovery.match(/'mapped'/g) ?? []).length, 0, 'and never decides what being mapped permits')
  for (const [label, source] of [['the action', action], ['the client', client]] as const) {
    assert.equal((source.match(/'mapped'/g) ?? []).length, 0, `${label} does not decide what being mapped permits either`)
  }
  // The rule file stays pure: the map is read by the caller, so no database reaches it.
  for (const [label, source] of [['the rule', rule], ['the matcher', recovery]] as const) {
    assert.equal((source.match(/\bdb\.|@\/lib\/db|prisma/g) ?? []).length, 0, `${label} has no database dependency`)
  }

  // ROUND 6, HIGH 1: the unrecorded remote ASN id is retained by BOTH creators, not just logged.
  assert.equal((action.match(/const unrecordedExternalAsnId = error instanceof MintsoftAsnCreateVerificationError/g) ?? []).length, 2)
  assert.equal((action.match(/await recordUnverifiedMintsoftAsnCreate\(/g) ?? []).length, 2)
  assert.equal((action.match(/\.\.\.\(unrecordedExternalAsnId \? \{ unrecordedExternalAsnId \} : \{\}\)/g) ?? []).length, 2)
})

/**
 * o3d-66ca1: NOT FIXED, deliberately. A row quoting our POReference whose items ALL carry a null SourceLineId
 * (a warehouse-made ASN) can never be proven not-ours from its content: a lost create followed by a
 * product-link change would defeat any item-set proof (Codex R1/R2 on #1002). It refuses, whatever it holds.
 */
test('an all-unkeyed row quoting our reference always refuses, whatever products and quantities it holds', () => {
  const unkeyed: Item[][] = [
    [{ ID: 1, SourceLineId: null, ProductId: 900, QuantityExpected: 4 }],
    [{ ID: 1, SourceLineId: null, ProductId: 900, QuantityExpected: 10 }, { ID: 2, SourceLineId: null, ProductId: 901, QuantityExpected: 2.5 }],
    [{ ID: 1, SourceLineId: null, ProductId: 71, QuantityExpected: 5 }],
    [{ ID: 1, SourceLineId: null, QuantityExpected: 4 }],
  ]
  for (const items of unkeyed) {
    const asn = row('PO-1', 6, items)
    assert.equal(compareMintsoftAsnAgainstExpectation(asn, EXPECTATION).kind, 'lineIdentityUnreadable')
    const verdict = decideMintsoftAsnCreation([asn], { ...EXPECTATION, foreignExternalAsnIds: new Set<string>(), mapKnowledge: { kind: 'readable', mappedExternalAsnIds: new Set() } })
    assert.equal(verdict.kind, 'refused')
  }
})

/**
 * THE OPERATOR'S "WAREHOUSE-MADE" MARK. It lifts the refusal for the marked ASN id and nothing else: not another id, not another
 * source's marks (the caller reads the set per source), and never an ASN IMS has mapped as its own.
 */
const CRITERIA = (foreignExternalAsnIds: ReadonlySet<string>, mapped: readonly string[] = []) => ({
  ...EXPECTATION,
  foreignExternalAsnIds,
  mapKnowledge: { kind: 'readable' as const, mappedExternalAsnIds: new Set(mapped) },
})

test('foreign mark: a truly warehouse-made row (every item unkeyed, unmapped) refuses without a mark and is ruled out by a mark on that id', () => {
  assert.equal(decideMintsoftAsnCreation([PURE_UNKEYED_ROW], CRITERIA(new Set())).kind, 'refused')
  assert.equal(decideMintsoftAsnCreation([PURE_UNKEYED_ROW], CRITERIA(FOREIGN_900)).kind, 'absenceProven')
})

test('foreign mark: a MIXED row (some of our own SourceLineIds) stays refused even with a mark, and is never offered as markable', () => {
  const verdict = decideMintsoftAsnCreation([UNKEYED_ROW], CRITERIA(FOREIGN_900))
  assert.equal(verdict.kind, 'refused')
  assert.deepEqual((verdict as unknown as { error: { markableExternalAsnIds: string[] } }).error.markableExternalAsnIds, [])
  const pure = decideMintsoftAsnCreation([PURE_UNKEYED_ROW], CRITERIA(new Set()))
  assert.deepEqual((pure as unknown as { error: { markableExternalAsnIds: string[] } }).error.markableExternalAsnIds, ['900'])
  const mappedPure = decideMintsoftAsnCreation([PURE_UNKEYED_ROW], CRITERIA(new Set(), ['900']))
  assert.deepEqual((mappedPure as unknown as { error: { markableExternalAsnIds: string[] } }).error.markableExternalAsnIds, [], 'a mapped id is not offered')
})

test('foreign mark: does not override same, linesOverlap, quantity, quantityRounded, quantityUnreadable or warehouse differences', () => {
  for (const { kind, asn } of CASES.filter((entry) => !['operatorMarkedForeign', 'lineIdentityUnreadable', 'reference', 'linesUnrelated'].includes(entry.kind))) {
    assert.equal(compareMintsoftAsnAgainstExpectation(asn, EXPECTATION, FOREIGN_900).kind, kind, `${kind} is not overridden by a mark on its id`)
  }
  const overlapMarked = decideMintsoftAsnCreation([CASES.find((c) => c.kind === 'linesOverlap')!.asn], CRITERIA(FOREIGN_900))
  assert.equal(overlapMarked.kind, 'refused')
})

test('foreign mark: marks apply only when the ASN map was read and the id is unmapped (unknown and mapped apply none)', () => {
  assert.equal(foreignMarksThatApplyTo('unmapped', FOREIGN_900), FOREIGN_900)
  assert.equal(foreignMarksThatApplyTo('mapped', FOREIGN_900).size, 0)
  assert.equal(foreignMarksThatApplyTo('unknown', FOREIGN_900).size, 0)
  const unreadableMap = decideMintsoftAsnCreation([PURE_UNKEYED_ROW], { ...EXPECTATION, foreignExternalAsnIds: FOREIGN_900, mapKnowledge: { kind: 'unreadable', detail: 'down' } })
  assert.equal(unreadableMap.kind, 'refused', 'an unreadable map applies no mark')
})

test('foreign mark: a mark on one id does not lift the refusal for a different id', () => {
  const other = normalizeMintsoftAsnListRowForRecovery({ ID: 901, POReference: 'PO-1', WarehouseId: 6, Items: [{ ID: 1, SourceLineId: null, QuantityExpected: 4 }] })
  assert.equal(other.externalAsnId, '901')
  const verdict = decideMintsoftAsnCreation([PURE_UNKEYED_ROW, other], CRITERIA(FOREIGN_900))
  assert.equal(verdict.kind, 'refused', 'the marked row is out, the unmarked one still refuses')
  assert.match((verdict as { error: Error }).error.message, /ASN 901 /)
  assert.doesNotMatch((verdict as { error: Error }).error.message, /ASN 900/)
})

test('foreign mark: marks for another source are not in this source set, so nothing is lifted (the caller reads per source)', () => {
  assert.equal(decideMintsoftAsnCreation([PURE_UNKEYED_ROW], CRITERIA(new Set(['777']))).kind, 'refused')
})

test('foreign mark: an ASN IMS has mapped as its own is never disowned, even if a mark for its id exists', () => {
  const ours = row('PO-1', 6, OURS)
  assert.equal(decideMintsoftAsnCreation([ours], CRITERIA(FOREIGN_900, ['900'])).kind, 'existingAsn')
  assert.equal(decideMintsoftAsnCreation([PURE_UNKEYED_ROW], CRITERIA(FOREIGN_900, ['900'])).kind, 'refused', 'a mapped row keeps refusing; the mark does not apply')
})
