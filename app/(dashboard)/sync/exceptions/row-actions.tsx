'use client'

import { useCallback, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { CheckCircle2, Loader2, XCircle } from 'lucide-react'
import { useStepUpReauth, isFreshAuthFailure, type MaybeFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { useToast } from '@/components/ui/toast'

export type RowActionResult = MaybeFreshAuthFailure & { success?: boolean; error?: string; notice?: string }
type RowState = { pending: boolean; ok?: boolean; message?: string }

/**
 * Pending and result state PER ROW of the exception inbox, so one click does not lock the page and the answer appears where the click was. The same
 * answer is also raised as a toast naming the record, because a row that succeeded usually leaves the list on the refresh that follows. What the
 * action does, who may do it and the one retry after a fresh sign-in are unchanged.
 */
export function useRowActions() {
  const router = useRouter()
  const toast = useToast()
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [rows, setRows] = useState<Record<string, RowState>>({})
  const inFlight = useRef(new Set<string>())
  const reauth = useRef<Promise<boolean> | null>(null)

  /** Two rows can need a fresh sign-in at once: they share one prompt. */
  const askOnce = useCallback(() => {
    reauth.current ??= promptReauth().finally(() => { reauth.current = null })
    return reauth.current
  }, [promptReauth])

  const withStepUp = useCallback(async <T extends MaybeFreshAuthFailure>(run: () => Promise<T>): Promise<T> => {
    const result = await run()
    if (isFreshAuthFailure(result) && (await askOnce())) return run()
    return result
  }, [askOnce])

  const set = useCallback((key: string, state: RowState) => setRows((current) => ({ ...current, [key]: state })), [])

  const run = useCallback(async (
    key: string,
    /** What the operator calls the record, for the message. */
    record: string,
    action: () => Promise<MaybeFreshAuthFailure>,
    successMessage: string,
    authMessage = 'Fresh sign-in required for replay actions.',
  ) => {
    if (inFlight.current.has(key)) return
    inFlight.current.add(key)
    set(key, { pending: true })
    const fail = (message: string) => {
      set(key, { pending: false, ok: false, message })
      toast.error(`${record}: ${message}`)
    }
    try {
      const result = (await withStepUp(action)) as RowActionResult | undefined
      if (isFreshAuthFailure(result)) return fail(authMessage)
      if (!result || result.success !== true) return fail(typeof result?.error === 'string' ? result.error : 'The action failed.')
      // The SERVER's sentence wins when it has one: only it knows what happened (a debt can still be owed after "handled"). Such a sentence
      // stays on screen until dismissed.
      const served = typeof result.notice === 'string' && result.notice !== '' ? result.notice : null
      const message = served ?? successMessage
      set(key, { pending: false, ok: true, message })
      if (served) toast.warning(`${record}: ${message}`)
      else toast.success(`${record}: ${message}`)
      router.refresh()
    } catch {
      fail('The request did not complete. Reload the page to see what happened before trying again.')
    } finally {
      inFlight.current.delete(key)
    }
  }, [router, set, toast, withStepUp])

  const pending = useCallback((key: string) => rows[key]?.pending === true, [rows])

  return { run, pending, rows, withStepUp, stepUpDialog }
}

/** The live region beside a row's controls. Always rendered, so a screen reader hears what appears in it. */
export function RowStatus({ state }: { state: RowState | undefined }) {
  return (
    <div role="status" aria-live="polite" className="text-xs whitespace-normal text-left">
      {state?.pending ? (
        <span className="mt-1 inline-flex items-center gap-1 text-muted-foreground"><Loader2 aria-hidden="true" className="size-3 animate-spin" />Working…</span>
      ) : state?.message ? (
        <span className={`mt-1 inline-flex items-start gap-1 rounded-md px-1.5 py-0.5 ${state.ok ? 'bg-success-soft text-success-ink' : 'bg-danger-soft text-danger-ink'}`}>
          {state.ok ? <CheckCircle2 aria-hidden="true" className="mt-0.5 size-3 shrink-0" /> : <XCircle aria-hidden="true" className="mt-0.5 size-3 shrink-0" />}
          <span>{state.message}</span>
        </span>
      ) : null}
    </div>
  )
}
