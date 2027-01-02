'use client'

import { useMemo } from 'react'
import { Toast } from '@base-ui/react/toast'
import { AlertTriangle, CheckCircle2, X, XCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import { toastOptions, type ToastKind } from '@/lib/ui/toast-options'
import { TONE_CLASSES } from '@/lib/ui/status'

/**
 * Short messages about what an action did, on top of the Base UI toast primitive: a polite live region for success, an
 * alert for errors, timers that pause on hover and focus, F6 to reach them, and no focus stealing. Mounted once in the
 * dashboard layout. An error is ALSO shown next to the control that caused it: a toast is not the only sign.
 */
export function ToastProvider({ children }: { children: React.ReactNode }) {
  return (
    <Toast.Provider limit={5}>
      {children}
      <Toast.Portal>
        <Toast.Viewport
          // Bottom of the screen, clear of the page actions at the top. Only the toasts themselves take clicks.
          className="pointer-events-none fixed inset-x-3 bottom-3 z-[60] flex max-h-[50vh] flex-col-reverse gap-2 overflow-y-auto sm:left-auto sm:w-96"
        >
          <ToastList />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  )
}

const KIND: Record<ToastKind, { label: string; icon: typeof X; tone: string }> = {
  success: { label: 'Success', icon: CheckCircle2, tone: TONE_CLASSES.success.soft },
  warning: { label: 'Warning', icon: AlertTriangle, tone: TONE_CLASSES.warning.soft },
  error: { label: 'Error', icon: XCircle, tone: TONE_CLASSES.danger.soft },
}

function ToastList() {
  const { toasts } = Toast.useToastManager()
  return toasts.map((toast) => {
    const kind = KIND[(toast.type as ToastKind | undefined) ?? 'success']
    return (
      <Toast.Root
        key={toast.id}
        toast={toast}
        swipeDirection={[]}
        // Not a dialog: a toast never takes focus, and a dialog role here would be mistaken for the page's dialogs.
        role="group"
        aria-modal={undefined}
        aria-label={kind.label}
        data-testid="toast"
        className={cn(
          'pointer-events-auto flex shrink-0 items-start gap-2 rounded-lg border p-3 text-sm shadow-md data-[limited]:hidden motion-safe:transition-opacity data-[ending-style]:opacity-0 data-[starting-style]:opacity-0',
          kind.tone,
        )}
      >
        <kind.icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
        <Toast.Description role={toast.type === 'error' ? 'alert' : undefined} className="min-w-0 flex-1 whitespace-pre-line [overflow-wrap:anywhere]" />
        <Toast.Close
          // Base UI hides the button from screen readers until the list is hovered or focused, while it stays focusable.
          aria-hidden={false}
          aria-label="Dismiss notification"
          className="-m-1 inline-flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-black/10 dark:hover:bg-white/10"
        >
          <X aria-hidden="true" className="h-4 w-4" />
        </Toast.Close>
      </Toast.Root>
    )
  })
}

export function useToast() {
  const { add } = Toast.useToastManager()
  return useMemo(
    () => ({
      success: (message: string) => { add(toastOptions('success', message)) },
      /** Done, but the operator has to read something: stays until dismissed. */
      warning: (message: string) => { add(toastOptions('warning', message)) },
      error: (message: string) => { add(toastOptions('error', message)) },
    }),
    [add],
  )
}
