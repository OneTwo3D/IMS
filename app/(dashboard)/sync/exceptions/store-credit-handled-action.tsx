'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { markStoreCreditAllocationHandledAction, type MarkStoreCreditAllocationHandledResult } from '@/app/actions/refused-actions'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'

/** Mark handled on a lost store-credit allocation row, once the credit note was checked (and applied if needed) in the ledger. */
export function StoreCreditHandledAction({ id, version }: { id: string; version: string }) {
  const router = useRouter()
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')

  function handled() {
    setError('')
    startTransition(async () => {
      let result: MarkStoreCreditAllocationHandledResult = await markStoreCreditAllocationHandledAction(id, version)
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await markStoreCreditAllocationHandledAction(id, version)
      if (isFreshAuthFailure(result)) return setError('A fresh sign-in is needed to mark this handled.')
      if (!('success' in result) || result.success !== true) return setError(('error' in result && result.error) || 'The row was not marked handled.')
      router.refresh()
    })
  }

  return (
    <div className="space-y-1">
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button size="sm" disabled={isPending} onClick={handled}>Mark handled</Button>
      {stepUpDialog}
    </div>
  )
}
