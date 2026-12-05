import assert from 'node:assert/strict'
import test from 'node:test'

import { SHADOW_RECORD_DECLARATIONS } from '../../scripts/producer-census-declarations.ts'
import {
  runShadowRecordCensus,
  scanShadowRecordSites,
  shadowRecordFindings,
  type ShadowRecordDeclaration,
} from '../../scripts/producer-census-shadow.ts'

/**
 * THE SHADOW-RECORD CENSUS, AND PROOF THAT IT CAN FAIL: every shadow write either reports a failed write to
 * `outbound:status` (reportUnrecordedShadow from a catch clause) or is declared with a reason.
 */

const WIRED = `
  import { recordOutboundShadow } from '@/lib/domain/outbound-shadow/record'
  import { reportUnrecordedShadow } from '@/lib/domain/outbound-shadow/unrecorded'
  export async function hold(client: object) {
    try {
      await recordOutboundShadow(client, { destination: 'x' })
    } catch (error) {
      reportUnrecordedShadow({ destination: 'x', operation: 'y', subject: 'z', error })
    }
  }
`
const UNWIRED = `
  import { recordOutboundShadow } from '@/lib/domain/outbound-shadow/record'
  export async function newSeam(client: object) {
    await recordOutboundShadow(client, { destination: 'x' })
  }
`

test('the real tree: every shadow-write site is wired or declared, and the scan reached them', () => {
  const result = runShadowRecordCensus(process.cwd(), SHADOW_RECORD_DECLARATIONS)
  console.log(`# shadow-record census: ${JSON.stringify(result.counts)}`)
  assert.deepEqual(result.failures, [])
  assert.ok(result.counts.filesScanned >= 800)
  assert.ok(result.counts.wired >= 5, 'the xero, outbox, woocommerce and mintsoft seams are wired')
})

test('a wired site (report in a catch after the write) is green', () => {
  const sites = scanShadowRecordSites(WIRED, 'lib/new/wired.ts')
  assert.equal(sites.length, 1)
  assert.equal(sites[0]!.wired, true)
  assert.deepEqual(shadowRecordFindings(sites, []).failures, [])
})

test('MUTATION: a NEW undeclared site that never reports is red, and the message names the fix', () => {
  const sites = scanShadowRecordSites(UNWIRED, 'lib/new/seam.ts')
  const { failures } = shadowRecordFindings(sites, [])
  assert.equal(failures.length, 1)
  assert.match(failures[0]!, /SHADOW-RECORD NEW SITE lib\/new\/seam\.ts::newSeam::recordOutboundShadow#1/)
  assert.match(failures[0]!, /SHADOW_RECORD_DECLARATIONS/)
})

test('MUTATION: removing the report from a wired site turns it red', () => {
  const mutated = WIRED.replace(/reportUnrecordedShadow\(\{[^}]*\}\)/, 'void error')
  const { failures } = shadowRecordFindings(scanShadowRecordSites(mutated, 'lib/new/wired.ts'), [])
  assert.equal(failures.length, 1)
})

test('a report that is not in a catch, or comes BEFORE the write, does not count', () => {
  const notCatch = `export async function f(c: object) { await recordOutboundShadow(c, {}); reportUnrecordedShadow({ destination: 'a', operation: 'b', subject: 'c', error: 1 }) }`
  assert.equal(scanShadowRecordSites(notCatch, 'lib/a.ts')[0]!.wired, false)
  const before = `export async function f(c: object) { try { reportUnrecordedShadow({}) } catch {} ; await recordOutboundShadow(c, {}) }`
  assert.equal(scanShadowRecordSites(before, 'lib/b.ts')[0]!.wired, false)
})

test('attachShadowSyncLog is a shadow write too, and a member call is found', () => {
  const sites = scanShadowRecordSites(`export async function f(c: object) { await shadow.attachShadowSyncLog(c, 'a', 'b') }`, 'lib/c.ts')
  assert.equal(sites.length, 1)
  assert.equal(sites[0]!.primitive, 'attachShadowSyncLog')
})

test('a declaration with a reason makes an unwired site green; without a real reason it is red', () => {
  const sites = scanShadowRecordSites(UNWIRED, 'lib/new/seam.ts')
  const good: ShadowRecordDeclaration = { file: 'lib/new/seam.ts', decl: 'newSeam', primitive: 'recordOutboundShadow', reason: 'The failure aborts the surrounding transaction, so no evidence is lost.' }
  assert.deepEqual(shadowRecordFindings(sites, [good]).failures, [])
  assert.ok(shadowRecordFindings(sites, [{ ...good, reason: 'ok' }]).failures.some((f) => /reason is missing/.test(f)))
})

test('a stale declaration (no site, or the site is wired after all) is red', () => {
  const decl: ShadowRecordDeclaration = { file: 'lib/new/wired.ts', decl: 'hold', primitive: 'recordOutboundShadow', reason: 'A reason that is long enough to count.' }
  assert.ok(shadowRecordFindings(scanShadowRecordSites(WIRED, 'lib/new/wired.ts'), [decl]).failures.some((f) => /STALE DECLARATION/.test(f)))
  assert.ok(shadowRecordFindings([], [decl]).failures.some((f) => /no call site matches/.test(f)))
})

test('the retirement tool is declared, not wired: its failure rolls the retirement back', () => {
  assert.ok(SHADOW_RECORD_DECLARATIONS.length >= 4)
  assert.ok(SHADOW_RECORD_DECLARATIONS.every((d) => d.file === 'lib/domain/outbound-shadow/retire-held-backlog.ts'))
})
