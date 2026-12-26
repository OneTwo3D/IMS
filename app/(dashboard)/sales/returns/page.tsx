import type { Metadata } from 'next'
import { AccessDenied } from '@/components/auth/access-denied'
import { getReturnCaseList } from '@/app/actions/return-cases'
import { authorizePage } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { readSavedColumns } from '@/lib/ui/saved-columns-server'
import { SAVED_COLUMNS_KEYS } from '@/lib/ui/saved-columns'
import { ReturnsListClient } from './returns-list-client'

export const metadata: Metadata = { title: 'Returns (RMA)' }

export default async function ReturnCasesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const gate = await authorizePage('sales')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />
  const data = await getReturnCaseList(await searchParams)

  if (!data.enabled) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">Returns (RMA)</h1>
        <p>The Returns (RMA) section is switched off.</p>
      </div>
    )
  }

  return (
    <ReturnsListClient
      list={data.list}
      filters={data.filters}
      reasons={data.reasons}
      canOpen={hasPermission(gate.session.user.role, 'sales.process')}
      savedColumns={await readSavedColumns(SAVED_COLUMNS_KEYS.returnCases)}
    />
  )
}
