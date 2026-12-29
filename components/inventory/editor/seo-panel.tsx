'use client'

import { useState, type ReactNode } from 'react'

import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { ToneBadge } from '@/components/ui/status-badge'
import { Textarea } from '@/components/ui/textarea'
import type { CopyFields } from '@/lib/domain/product-master/copy/types'

import type { SectionProps } from './section-description'
import { findingField, plainText, type Finding } from './editor-model'

export type SharePicture = { id: string; label: string; src: string }

/** The findings that stand at one field. */
function At({ id, findings }: { id: string; findings: readonly Finding[] }) {
  if (findings.length === 0) return null
  return (
    <ul id={`${id}-finding`} className="space-y-1 text-sm">
      {findings.map((finding) => (
        <li key={`${finding.code} ${finding.detail}`}>
          <ToneBadge tone={finding.severity === 'block' ? 'danger' : 'warning'}>{finding.severity === 'block' ? 'Blocks approval' : 'Warning'}</ToneBadge> {finding.detail}
        </li>
      ))}
    </ul>
  )
}

/** A field with its label, hint and findings. */
function Field({ id, label, hint, findings, children }: { id: string; label: string; hint?: string; findings: readonly Finding[]; children: (described: string | undefined) => ReactNode }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      {children(findings.length > 0 ? `${id}-finding` : undefined)}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      <At id={id} findings={findings} />
    </div>
  )
}

/** At most this much of a text is shown as the search engine's own snippet. */
const SNIPPET = 160

/** Search engines: how the result looks, and every stored search field. */
export function SeoPanel({ fields, onChange, readOnly, disabled = false, shopHost, pictures, findings }: SectionProps & { shopHost: string | null; pictures: SharePicture[]; findings: readonly Finding[] }) {
  const off = (field: string) => disabled || readOnly.has(field)
  const seo = (change: Partial<CopyFields['seo']>) => onChange({ ...fields, seo: { ...fields.seo, ...change } })
  const [choosing, setChoosing] = useState(false)
  const at = (field: string) => findings.filter((finding) => findingField(finding.code) === field)
  const chosen = pictures.find((picture) => picture.id === fields.seo.shareImageMediaId)
  const shared = chosen ?? (fields.seo.shareImageMediaId ? undefined : pictures[0])
  const snippet = plainText(fields.shortDescription || fields.description || '')
  const description = fields.seo.description || (snippet.length > SNIPPET ? `${snippet.slice(0, SNIPPET)}…` : snippet)
  return (
    <div className="space-y-4">
      <div className="space-y-0.5 rounded-md border p-3" aria-label="Preview in Google" role="group">
        <p className="text-xs text-muted-foreground">Preview in Google</p>
        <p className="wrap-anywhere text-xs text-muted-foreground">{shopHost ?? 'the webshop'} › … › {fields.slug}</p>
        <p className="text-lg text-primary">{fields.seo.titleOverride || fields.name}</p>
        <p className="text-sm">{description}</p>
      </div>
      <Field id="copy-title" label="Title in search results" findings={at('copy-title')} hint={fields.seo.titleOverride ? undefined : 'Empty: the product name is used.'}>
        {(described) => <Input id="copy-title" aria-describedby={described} placeholder={fields.name} value={fields.seo.titleOverride ?? ''} disabled={off('seo.titleOverride')} onChange={(event) => seo({ titleOverride: event.target.value || null })} />}
      </Field>
      <Field id="copy-search-description" label="Description in search results" findings={at('copy-search-description')} hint={fields.seo.description ? undefined : 'Empty: the search engine takes its own words from the page. Above: the start of the text.'}>
        {(described) => <Textarea id="copy-search-description" rows={4} aria-describedby={described} value={fields.seo.description ?? ''} disabled={off('seo.description')} onChange={(event) => seo({ description: event.target.value || null })} />}
      </Field>
      <Field id="copy-keyphrase" label="Focus keyphrase" findings={at('copy-keyphrase')}>
        {(described) => <Input id="copy-keyphrase" aria-describedby={described} value={fields.seo.focusKeyphrase ?? ''} disabled={off('seo.focusKeyphrase')} onChange={(event) => seo({ focusKeyphrase: event.target.value || null })} />}
      </Field>
      <div className="flex flex-wrap gap-6">
        <div className="space-y-1">
          <p className="text-sm font-medium" id="copy-share-label">Picture when shared</p>
          <div className="flex items-center gap-2">
            {shared ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={shared.src} alt="" width={64} height={64} className="h-16 w-16 rounded border bg-muted object-contain" />
            ) : null}
            <div className="text-sm">
              <p className="wrap-anywhere">{fields.seo.shareImageMediaId ? (chosen?.label ?? 'A picture that is gone') : 'Product picture'}</p>
              <button type="button" id="copy-share" className="underline" aria-expanded={choosing} disabled={off('seo.shareImageMediaId')} onClick={() => setChoosing(!choosing)}>Choose another</button>
            </div>
          </div>
          {choosing ? (
            <fieldset className="flex flex-wrap gap-2">
              <legend className="sr-only">Picture when shared</legend>
              {[{ id: '', label: 'The product picture', src: pictures[0]?.src }, ...pictures].map((picture) => (
                <label key={picture.id} className="relative block cursor-pointer rounded border p-0.5 has-checked:border-primary has-checked:ring-2 has-checked:ring-primary has-focus-visible:ring-2 has-focus-visible:ring-ring">
                  <input type="radio" name="share-picture" className="sr-only" checked={(fields.seo.shareImageMediaId ?? '') === picture.id} disabled={off('seo.shareImageMediaId')} onChange={() => seo({ shareImageMediaId: picture.id || null })} />
                  {picture.src ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={picture.src} alt={picture.label} width={56} height={56} className="h-14 w-14 object-contain" />
                  ) : <span className="block h-14 w-14 text-xs">{picture.label}</span>}
                  {picture.id === '' ? <span className="absolute inset-x-0 bottom-0 bg-background/90 text-center text-[10px]">Default</span> : null}
                </label>
              ))}
            </fieldset>
          ) : null}
        </div>
        <div className="space-y-1">
          <p className="text-sm font-medium" id="copy-noindex-label">Show in search engines</p>
          <Switch id="copy-noindex" aria-labelledby="copy-noindex-label" checked={!fields.seo.noindex} disabled={off('seo.noindex')} onCheckedChange={(shown) => seo({ noindex: !shown })} />
        </div>
      </div>
      <Field id="copy-canonical" label="Canonical address" findings={at('copy-canonical')}>
        {(described) => <Input id="copy-canonical" aria-describedby={described} placeholder="This page" value={fields.seo.canonicalOverride ?? ''} disabled={off('seo.canonicalOverride')} onChange={(event) => seo({ canonicalOverride: event.target.value || null })} />}
      </Field>
    </div>
  )
}
