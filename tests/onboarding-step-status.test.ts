import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  countsAsVisited,
  initialSkippedSteps,
  ONBOARDING_LATER_LOCATIONS,
  onboardingStepStatus,
  OPTIONAL_ONBOARDING_STEP_KEYS,
  parseSkippedSteps,
  skippedAfterLeaving,
} from '@/lib/domain/onboarding/step-status'

/** A step passed without being set up is shown as skipped, never ticked. */

test('leaving an optional step forwards without setting it up records a skip, and setting it up clears it', () => {
  const skipped = skippedAfterLeaving(new Set(), { key: 'tax', ready: false, forward: true })
  assert.deepEqual([...skipped], ['tax'])
  assert.deepEqual([...skippedAfterLeaving(skipped, { key: 'tax', ready: true, forward: true })], [])
})

test('going back from an untouched step records nothing, and a required step is never recorded', () => {
  assert.deepEqual([...skippedAfterLeaving(new Set(), { key: 'tax', ready: false, forward: false })], [])
  assert.deepEqual([...skippedAfterLeaving(new Set(), { key: 'company', ready: false, forward: true })], [])
})

test('going back from an untouched step leaves it pending, not done', () => {
  const back = { key: 'tax', ready: false, forward: false }
  assert.equal(countsAsVisited(back), false)
  assert.equal(onboardingStepStatus({ visited: countsAsVisited(back), skipped: skippedAfterLeaving(new Set(), back).has('tax'), setUp: false }), 'pending')
  assert.equal(countsAsVisited({ ready: true, forward: false }), true)
  assert.equal(countsAsVisited({ ready: false, forward: true }), true)
})

test('status is pending until visited, then skipped or done; proof in the data outranks an earlier skip', () => {
  assert.equal(onboardingStepStatus({ visited: false, skipped: false, setUp: true }), 'pending')
  assert.equal(onboardingStepStatus({ visited: true, skipped: true, setUp: false }), 'skipped')
  assert.equal(onboardingStepStatus({ visited: true, skipped: true, setUp: true }), 'done')
  assert.equal(onboardingStepStatus({ visited: true, skipped: false, setUp: false }), 'done')
})

test('a stored list keeps only optional step keys', () => {
  assert.equal(parseSkippedSteps(null), null)
  assert.deepEqual(parseSkippedSteps(''), [])
  assert.deepEqual(parseSkippedSteps('tax,company,nonsense,tax,products'), ['tax', 'products'])
})

test('a resumed wizard with nothing stored treats an earlier step as skipped unless the data shows otherwise', () => {
  const prior = ['welcome', 'company', 'currency', 'integrations', 'tax', 'warehouses']
  assert.deepEqual(initialSkippedSteps(null, prior, (key) => key === 'tax'), ['integrations', 'warehouses'])
  assert.deepEqual(initialSkippedSteps(['products'], prior, () => false), ['products'])
})

test('every optional step names where to set it up later, and the wizard marks the same steps optional', () => {
  const shell = readFileSync('app/(dashboard)/onboarding/onboarding-client.tsx', 'utf8')
  const optionalInWizard = [...shell.matchAll(/\{ key: '([a-z-]+)',[^}]*skippable: true \}/g)].map((m) => m[1])
  assert.deepEqual(optionalInWizard, [...OPTIONAL_ONBOARDING_STEP_KEYS])
  for (const key of OPTIONAL_ONBOARDING_STEP_KEYS) assert.ok(ONBOARDING_LATER_LOCATIONS[key], key)
})

test('the tax step is not tied to one accounting connector', () => {
  const shell = readFileSync('app/(dashboard)/onboarding/onboarding-client.tsx', 'utf8')
  assert.doesNotMatch(shell, /plugins\.xero|and Xero tax rates/)
})
