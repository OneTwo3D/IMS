export type ToastKind = 'success' | 'warning' | 'error'

/** How long a success stays: long enough to read it, at least 5 and at most 12 seconds. Hover and focus pause it. */
export function successDurationMs(message: string): number {
  return Math.min(12000, Math.max(5000, message.length * 70))
}

/**
 * Only success closes by itself; warnings and errors stay until dismissed. An error's text is role="alert" (components/ui/toast.tsx).
 * Base UI's `priority: 'high'` is NOT used: it puts aria-hidden on the toast, and with it on the focusable dismiss button.
 */
export function toastOptions(kind: ToastKind, message: string) {
  return {
    type: kind,
    description: message,
    timeout: kind === 'success' ? successDurationMs(message) : 0,
  }
}
