import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { validateMobilePin } from '../lib/mobile/pin-policy.ts'

mock.module('@/app/actions/mobile-devices', { namedExports: { setMobilePin: async () => ({ ok: true }) } })
mock.module('@/components/auth/use-step-up-reauth', {
  namedExports: { useStepUpReauth: () => ({ promptReauth: async () => false, stepUpDialog: null }), isFreshAuthFailure: () => false },
})

test('a PIN that reads as a date is refused', () => {
  const dates = [
    '140385', // DDMMYY
    '031485', // MMDDYY
    '850314', // YYMMDD
    '290223', // 29 February, whatever the two-digit year
    '14031985', // DDMMYYYY
    '03141985', // MMDDYYYY
    '19850314', // YYYYMMDD
    '31122020',
  ]
  for (const pin of dates) assert.match(validateMobilePin(pin) ?? '', /date/, pin)
})

test('a PIN that is no date is accepted', () => {
  const others = [
    '482915', '907316', '135790', '640193',
    '320185', // no day 32 and no month 32
    '310485', // April has 30 days, and neither other reading works
    '14031785', // year 1785
    '21850314', // year 2185
    '1403857', // 7 digits
    '140319850', // 9 digits
  ]
  for (const pin of others) assert.equal(validateMobilePin(pin), null, pin)
})

test('the PIN form says when the PIN is locked', async () => {
  const { ScannerPinForm } = await import('../components/profile/scanner-pin.tsx')
  assert.match(renderToStaticMarkup(createElement(ScannerPinForm, { locked: true })), /PIN is locked/)
  assert.doesNotMatch(renderToStaticMarkup(createElement(ScannerPinForm, { locked: false })), /PIN is locked/)
})
