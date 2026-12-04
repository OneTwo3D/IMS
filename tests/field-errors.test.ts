import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fieldErrorText, friendlyFieldError } from '@/lib/forms/field-errors'

test('empty required string becomes "Enter a ..."', () => {
  assert.equal(friendlyFieldError('SKU', 'Too small: expected string to have >=1 characters'), 'Enter an SKU.')
  assert.equal(friendlyFieldError('Name', 'Too small: expected string to have >=1 characters'), 'Enter a name.')
  assert.equal(friendlyFieldError('Supplier name', 'Required'), 'Enter a supplier name.')
  assert.equal(friendlyFieldError('Name', 'Invalid input: expected string, received undefined'), 'Enter a name.')
})

test('too-long and non-number messages are reworded', () => {
  assert.equal(friendlyFieldError('Name', 'Too big: expected string to have <=200 characters'), 'Name must be 200 characters or fewer.')
  assert.equal(friendlyFieldError('Weight', 'Invalid input: expected number, received NaN'), 'Weight must be a number.')
})

test('already-readable messages pass through; empty stays empty', () => {
  assert.equal(friendlyFieldError('SKU', 'SKU already exists'), 'SKU already exists')
  assert.equal(friendlyFieldError('SKU', undefined), '')
})

test('fieldErrorText maps the first message and honours dismissal', () => {
  const errors = { sku: ['Too small: expected string to have >=1 characters', 'x'] }
  assert.equal(fieldErrorText(errors, 'sku', 'SKU'), 'Enter an SKU.')
  assert.equal(fieldErrorText(errors, 'sku', 'SKU', new Set(['sku'])), undefined)
  assert.equal(fieldErrorText(errors, 'name', 'Name'), undefined)
  assert.equal(fieldErrorText(undefined, 'name', 'Name'), undefined)
})
