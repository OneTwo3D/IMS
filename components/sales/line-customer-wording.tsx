'use client'

import { useId, useState } from 'react'
import { orderLanguageName } from '@/lib/domain/sales/order-language-name'

/**
 * The customer's own wording of an order line, shown on request beside the English text staff read. A real button: it is reached with Tab, pressed
 * with Enter or Space, and says what it does to a screen reader.
 */
export function LineCustomerWording({ language, text, lineText }: { language: string | null | undefined; text: string; lineText: string }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const label = `${open ? 'Hide' : 'Show'} the customer's wording (${orderLanguageName(language)}) of ${lineText}`
  return (
    <>
      <button
        type="button"
        className="ml-2 inline-flex items-center rounded-sm border border-input px-1 py-0 text-[10px] font-medium uppercase hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={label}
        title={label}
        onClick={() => setOpen((value) => !value)}
      >
        {language ?? '?'}
      </button>
      {open && (
        <span id={id} lang={language ?? undefined} className="mt-0.5 block text-xs text-muted-foreground">
          {text}
        </span>
      )}
    </>
  )
}
