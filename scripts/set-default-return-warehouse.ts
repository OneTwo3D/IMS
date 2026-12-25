#!/usr/bin/env tsx
//
// Make ONE warehouse THE default return warehouse on an existing install, through the same transactional path the settings page uses:
// the flag is cleared on every other warehouse in the same transaction, and an activity log row records the operator and what changed.
// Needs DATABASE_URL. Writes nothing unless --apply is given.
//
//   tsx scripts/set-default-return-warehouse.ts --code QAR --operator <email>            # dry run (the default): says what would change
//   tsx scripts/set-default-return-warehouse.ts --code QAR --operator <email> --apply    # do it
//
// --operator is the email of the IMS user the activity log row is written for (the person who decided). It is only looked up, never printed.
// Refused when the warehouse does not exist, is inactive, or (return condition check switch on) is a quarantine warehouse, which may not carry the flag then.

import { setDefaultReturnWarehouse } from '../lib/domain/inventory/default-return-warehouse'
import { db } from '../lib/db/index'

function argValue(name: string): string | null {
  const index = process.argv.indexOf(name)
  const value = index >= 0 ? process.argv[index + 1] : undefined
  return value && !value.startsWith('--') ? value : null
}

async function main() {
  const apply = process.argv.includes('--apply') && !process.argv.includes('--dry-run')
  const code = argValue('--code')
  const operatorEmail = argValue('--operator')
  if (!code || !operatorEmail) {
    console.error('usage: tsx scripts/set-default-return-warehouse.ts --code <warehouse code> --operator <email of the IMS user deciding> [--apply]')
    process.exitCode = 2
    return
  }
  const operator = await db.user.findFirst({ where: { email: { equals: operatorEmail, mode: 'insensitive' } }, select: { id: true } })
  if (!operator) {
    console.error('[set-default-return-warehouse] no IMS user has that email; the activity log row must name a real operator. Nothing was changed.')
    process.exitCode = 1
    return
  }
  console.log(`[set-default-return-warehouse] mode: ${apply ? 'APPLY' : 'DRY RUN'}`)
  const result = await setDefaultReturnWarehouse(db, { code, userId: operator.id, source: 'scripts/set-default-return-warehouse', dryRun: !apply })
  if (!result.ok) {
    console.error(`[set-default-return-warehouse] refused: ${result.error}`)
    process.exitCode = 1
    return
  }
  if (result.warning) console.warn(`[set-default-return-warehouse] warning: ${result.warning}`)
  if (!result.changed) {
    console.log(`[set-default-return-warehouse] ${result.code} (${result.type}) is already the only default return warehouse. Nothing to do.`)
    return
  }
  const cleared = result.clearedCodes.length > 0 ? `; the flag is cleared on ${result.clearedCodes.join(', ')}` : ''
  console.log(`[set-default-return-warehouse] ${apply ? 'DONE' : 'would'}: ${result.code} (${result.type}) becomes the default return warehouse${cleared}.`)
  if (!apply) console.log('[set-default-return-warehouse] dry run: nothing was written. Re-run with --apply to do it.')
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(() => db.$disconnect())
