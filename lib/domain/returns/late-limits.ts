/** The three "late" limits of the return cases, in days (`npm run settings:set`, lib/domain/settings/system-switches.ts). */
import type { Prisma } from '@/app/generated/prisma/client'
import { DEFAULT_LATE_LIMITS, type LateLimits } from '@/lib/domain/returns/next-step'

export const LATE_LIMIT_SETTING_KEYS: Readonly<Record<keyof LateLimits, string>> = {
  unansweredDays: 'return_case_late_unanswered_days',
  unpaidDays: 'return_case_late_unpaid_days',
  goodsDays: 'return_case_late_goods_days',
}

/** A stored value that is not a whole number of days from 1 to 999 reads as the default. */
export async function readReturnCaseLateLimits(client: Prisma.TransactionClient): Promise<LateLimits> {
  const rows = await client.setting.findMany({ where: { key: { in: Object.values(LATE_LIMIT_SETTING_KEYS) } } })
  const stored = new Map(rows.map((row) => [row.key, row.value]))
  const days = (name: keyof LateLimits) => {
    const value = stored.get(LATE_LIMIT_SETTING_KEYS[name])
    return value && /^[1-9]\d{0,2}$/.test(value) ? Number(value) : DEFAULT_LATE_LIMITS[name]
  }
  return { unansweredDays: days('unansweredDays'), unpaidDays: days('unpaidDays'), goodsDays: days('goodsDays') }
}
