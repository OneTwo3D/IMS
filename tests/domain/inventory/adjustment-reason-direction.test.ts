import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { $Enums } from '@/app/generated/prisma/client'
import {
  ADJUSTMENT_REASON_DIRECTION_LABELS,
  ADJUSTMENT_REASON_DIRECTIONS,
  canReduceStock,
  SCRAP_REASON_WHERE,
} from '@/lib/domain/inventory/adjustment-reason-direction'

test('only reasons that reduce stock, or go both ways, can be used to write stock off', () => {
  assert.deepEqual(ADJUSTMENT_REASON_DIRECTIONS.filter(canReduceStock), ['REDUCES', 'BOTH'])
  assert.deepEqual(SCRAP_REASON_WHERE, { active: true, direction: { in: ['REDUCES', 'BOTH'] } })
})

test('every database direction is offered with a label', () => {
  assert.deepEqual([...ADJUSTMENT_REASON_DIRECTIONS].sort(), Object.values($Enums.AdjustmentReasonDirection).sort())
  assert.deepEqual(ADJUSTMENT_REASON_DIRECTIONS.map((d) => ADJUSTMENT_REASON_DIRECTION_LABELS[d]), ['Reduces stock', 'Adds stock', 'Both'])
})

test('the general adjustment list is not filtered by direction', () => {
  assert.doesNotMatch(readFileSync('app/actions/stock.ts', 'utf8'), /adjustment-reason-direction/)
})
