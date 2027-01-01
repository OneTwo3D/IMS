'use client'

import { useEffect, useRef, useState } from 'react'

import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import type { CopyFields } from '@/lib/domain/product-master/copy/types'

export type SectionProps = {
  fields: CopyFields
  onChange: (fields: CopyFields) => void
  /** Fields this language cannot change here (ReadOnly.fields of the editor). */
  readOnly: ReadonlySet<string>
  disabled?: boolean
}

/** The name, large, and under it the address the page has, edited on request. */
export function NameAndAddress({ fields, onChange, readOnly, disabled = false, shopHost, narrow = false }: SectionProps & {
  shopHost: string | null
  /** In half a column: the name wraps, so that the whole of it is seen. It stays one line of text. */
  narrow?: boolean
}) {
  const off = (field: string) => disabled || readOnly.has(field)
  // Open where there is no address yet, decided once: typing the address must not close what is being typed in.
  const [editing, setEditing] = useState(!fields.slug)
  // "Edit" goes when it is pressed: the focus goes on to the field it opened.
  const asked = useRef(false)
  const slug = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (editing && asked.current) slug.current?.focus()
  }, [editing])
  return (
    <div className="space-y-2">
      <Label htmlFor="copy-name" className="sr-only">Name</Label>
      {narrow
        ? <Textarea id="copy-name" placeholder="Name" rows={2} className="field-sizing-content text-lg font-semibold md:text-lg" value={fields.name} disabled={off('name')} onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault() }} onChange={(event) => onChange({ ...fields, name: event.target.value.replace(/[\r\n]+/g, ' ') })} />
        : <Input id="copy-name" placeholder="Name" className="h-12 text-xl font-semibold md:text-xl" value={fields.name} disabled={off('name')} onChange={(event) => onChange({ ...fields, name: event.target.value })} />}
      {editing ? (
        <div className="space-y-1">
          <Label htmlFor="copy-slug">Address (slug)</Label>
          <Input id="copy-slug" ref={slug} value={fields.slug} disabled={off('slug')} aria-describedby="copy-slug-help" onChange={(event) => onChange({ ...fields, slug: event.target.value })} />
          <p id="copy-slug-help" className="text-xs text-muted-foreground">Lower case letters, digits and hyphens. A copy cannot be saved without one.</p>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          Address: {shopHost ?? 'the webshop'}/…/<strong className="wrap-anywhere text-foreground">{fields.slug}</strong>{' '}
          <button type="button" id="copy-slug-edit" className="underline" aria-label="Edit the address" disabled={off('slug')} onClick={() => { asked.current = true; setEditing(true) }}>Edit</button>
        </p>
      )}
    </div>
  )
}
