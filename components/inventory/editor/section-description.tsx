'use client'

import { useState } from 'react'

import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { CopyFields } from '@/lib/domain/product-master/copy/types'

import { RichTextField } from './rich-text-field'

export type SectionProps = {
  fields: CopyFields
  onChange: (fields: CopyFields) => void
  /** Fields this language cannot change here (ReadOnly.fields of the editor). */
  readOnly: ReadonlySet<string>
  disabled?: boolean
}

/** Name and the two formatted texts, with the address and search fields folded away. */
export function SectionDescription({ fields, onChange, readOnly, disabled = false, pictures }: SectionProps & { pictures: { id: string; label: string }[] }) {
  const off = (field: string) => disabled || readOnly.has(field)
  // Open where there is no address yet, decided once: typing the address must not close what is being typed in.
  const [openAtFirst] = useState(!fields.slug)
  const seo = (change: Partial<CopyFields['seo']>) => onChange({ ...fields, seo: { ...fields.seo, ...change } })
  return (
    <section aria-labelledby="editor-description" className="space-y-3">
      <h2 id="editor-description" className="text-lg font-semibold">Description</h2>
      <div className="space-y-1">
        <Label htmlFor="copy-name">Name</Label>
        <Input id="copy-name" value={fields.name} disabled={off('name')} onChange={(event) => onChange({ ...fields, name: event.target.value })} />
      </div>
      <RichTextField label="Short description" value={fields.shortDescription ?? ''} disabled={off('shortDescription')} onChange={(shortDescription) => onChange({ ...fields, shortDescription: shortDescription || null })} />
      <RichTextField label="Long description" value={fields.description ?? ''} disabled={off('description')} onChange={(description) => onChange({ ...fields, description: description || null })} />
      <details open={openAtFirst} className="rounded-md border p-3">
        <summary className="cursor-pointer text-sm font-medium">Address and search fields</summary>
        <div className="mt-3 space-y-3">
          <div className="space-y-1">
            <Label htmlFor="copy-slug">Address (slug)</Label>
            <Input id="copy-slug" value={fields.slug} disabled={off('slug')} aria-describedby="copy-slug-help" onChange={(event) => onChange({ ...fields, slug: event.target.value })} />
            <p id="copy-slug-help" className="text-xs text-muted-foreground">Lower case letters, digits and hyphens. A copy cannot be saved without one.</p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="copy-title">Search title</Label>
            <Input id="copy-title" value={fields.seo.titleOverride ?? ''} disabled={off('seo.titleOverride')} onChange={(event) => seo({ titleOverride: event.target.value || null })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="copy-search-description">Search description</Label>
            <Textarea id="copy-search-description" value={fields.seo.description ?? ''} disabled={off('seo.description')} onChange={(event) => seo({ description: event.target.value || null })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="copy-share">Share picture</Label>
            <Select id="copy-share" value={fields.seo.shareImageMediaId ?? ''} disabled={off('seo.shareImageMediaId')} onChange={(event) => seo({ shareImageMediaId: event.target.value || null })}>
              <option value="">The first picture</option>
              {pictures.map((picture) => <option key={picture.id} value={picture.id}>{picture.label}</option>)}
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="copy-canonical">Canonical address</Label>
            <Input id="copy-canonical" value={fields.seo.canonicalOverride ?? ''} disabled={off('seo.canonicalOverride')} onChange={(event) => seo({ canonicalOverride: event.target.value || null })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="copy-keyphrase">Focus keyphrase</Label>
            <Input id="copy-keyphrase" value={fields.seo.focusKeyphrase ?? ''} disabled={off('seo.focusKeyphrase')} onChange={(event) => seo({ focusKeyphrase: event.target.value || null })} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="h-4 w-4" checked={fields.seo.noindex} disabled={off('seo.noindex')} onChange={(event) => seo({ noindex: event.target.checked })} />
            Keep this page out of search engines
          </label>
        </div>
      </details>
    </section>
  )
}
