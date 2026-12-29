'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'

/**
 * WHAT IS SAVED AT ONCE, unlike the texts: the categories, the tags and the brand. One action at a time per box; a choice made while one runs is said rather than dropped silently, and a
 * refusal because somebody else changed the thing reads it again.
 */

const NO_ANSWER = 'The action did not get an answer. Where you have been signed out, signing in again in another tab and repeating it here works.'

export const TAXONOMY_READ_ONLY = 'Read only: WooCommerce is the master of brands, categories, tags and attributes (group taxonomy).'

type Answer = { ok: true } | { ok: false; code: string; message: string }

export function useInstantSave() {
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [ignored, setIgnored] = useState('')
  const [pending, startTransition] = useTransition()

  /** `notTaken`: what to say where the last change is still being saved. */
  function save(action: () => Promise<Answer>, done: string, notTaken: string) {
    if (pending) return setIgnored(notTaken)
    setError(null)
    setMessage('')
    setIgnored('')
    startTransition(async () => {
      try {
        const result = await action()
        if (!result.ok) {
          setError(result.message)
          if (result.code === 'conflict') router.refresh()
          return
        }
        setMessage(done)
        router.refresh()
      } catch {
        // Inside the transition: an error thrown out of it would replace the whole page, and the editor with what is typed in it.
        setError(NO_ANSWER)
      }
    })
  }

  return { save, pending, error, status: [message, ignored].filter(Boolean).join(' ') }
}

export function SaveStatus({ status, error }: { status: string; error: string | null }) {
  return (
    <>
      <p aria-live="polite" role="status" className="text-sm">{status}</p>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </>
  )
}
