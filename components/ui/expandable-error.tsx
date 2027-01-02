'use client'

import { useState } from 'react'
import { Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'

/** An error in a table: one line until opened, then the whole text with a Copy button. Opens by mouse or keyboard. */
export function ExpandableError({ message }: { message: string }) {
  const [copied, setCopied] = useState(false)
  function copy() {
    navigator.clipboard.writeText(message).then(() => setCopied(true), () => setCopied(false))
  }
  return (
    <details>
      <summary className="max-w-48 cursor-pointer truncate rounded-sm focus-visible:outline-2 focus-visible:outline-ring">{message}</summary>
      <p className="mt-1 max-w-64 whitespace-pre-wrap break-words">{message}</p>
      <Button type="button" variant="outline" size="sm" className="mt-1 h-7 text-xs" onClick={copy}>
        <Copy className="mr-1 h-3 w-3" />{copied ? 'Copied' : 'Copy error'}
      </Button>
    </details>
  )
}
