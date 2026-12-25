/** The administrator switch of the return cases (default OFF; written by `npm run settings:set`, lib/domain/settings/system-switches.ts). */
import type { Prisma } from '@/app/generated/prisma/client'

export const RETURN_CASES_SWITCH_KEY = 'return_cases_enabled'

/** ON only for the exact string `true`. */
export async function readReturnCasesEnabled(client: Prisma.TransactionClient): Promise<boolean> {
  const row = await client.setting.findUnique({ where: { key: RETURN_CASES_SWITCH_KEY } })
  return row?.value === 'true'
}
