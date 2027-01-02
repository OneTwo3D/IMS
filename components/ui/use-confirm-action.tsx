'use client'

import { useState, type ReactNode } from 'react'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'

export type ConfirmActionRequest = {
  title: string
  /** States exactly what will happen. */
  description: ReactNode
  confirmLabel: string
  destructive?: boolean
  run: () => void
}

/**
 * Ask before a one-click action runs. A button calls `ask` with what will happen; `run` is called only
 * from the dialog's confirm button. Render `dialog` once in the component. This is a screen guard only:
 * the server action behind it keeps its own checks.
 */
export function useConfirmAction() {
  const [request, ask] = useState<ConfirmActionRequest | null>(null)
  const dialog = (
    <ConfirmDialog
      open={request !== null}
      onOpenChange={(open) => { if (!open) ask(null) }}
      title={request?.title ?? ''}
      description={request?.description}
      confirmLabel={request?.confirmLabel ?? 'Confirm'}
      destructive={request?.destructive}
      onConfirm={() => { ask(null); request?.run() }}
    />
  )
  return { ask, dialog }
}
