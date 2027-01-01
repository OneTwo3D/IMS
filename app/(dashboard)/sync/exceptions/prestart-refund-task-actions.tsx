'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { closePrestartRefundTaskAction, type ClosePrestartRefundTaskResult } from '@/app/actions/refused-actions'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'

// The wording of PRESTART_REFUND_OUTCOMES (lib/domain/prestart-refunds/task.ts), repeated here: that module is server-only.
const OUTCOMES = [
  { value: 'BOOKED_BY_HAND', label: 'Goods booked in by hand' },
  { value: 'NOTHING_CAME_BACK', label: 'Nothing came back' },
  { value: 'ALREADY_CORRECTED', label: 'Already corrected' },
] as const

/** Close a shop refund task by saying what happened to the goods. Nothing is booked by pressing these. */
export function PrestartRefundTaskActions({ id }: { id: string }) {
  const router = useRouter()
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')

  function close(outcome: (typeof OUTCOMES)[number]['value']) {
    setError('')
    startTransition(async () => {
      let result: ClosePrestartRefundTaskResult = await closePrestartRefundTaskAction(id, outcome)
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await closePrestartRefundTaskAction(id, outcome)
      if (isFreshAuthFailure(result)) return setError('A fresh sign-in is needed to close this task.')
      if (!('success' in result) || result.success !== true) return setError(('error' in result && result.error) || 'The task was not closed.')
      router.refresh()
    })
  }

  return (
    <div className="space-y-1">
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">Done:</span>
        {OUTCOMES.map((outcome) => (
          <Button key={outcome.value} size="sm" variant="outline" disabled={isPending} onClick={() => close(outcome.value)}>{outcome.label}</Button>
        ))}
      </div>
      {stepUpDialog}
    </div>
  )
}
