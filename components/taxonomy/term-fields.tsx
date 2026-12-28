'use client'

import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import type { TermSeo } from '@/lib/domain/product-master/taxonomy/terms'

/** The web page of a brand or category in one language, as typed. */
export type TermDraft = { slug: string; description: string; titleOverride: string; seoDescription: string; noindex: boolean; canonicalOverride: string; focusKeyphrase: string }

export const EMPTY_DRAFT: TermDraft = { slug: '', description: '', titleOverride: '', seoDescription: '', noindex: false, canonicalOverride: '', focusKeyphrase: '' }

export function draftOf(entry: { slug: string; description: string | null; seo: TermSeo } | undefined): TermDraft {
  if (!entry) return EMPTY_DRAFT
  const { seo } = entry
  return {
    slug: entry.slug,
    description: entry.description ?? '',
    titleOverride: seo.titleOverride ?? '',
    seoDescription: seo.description ?? '',
    noindex: seo.noindex,
    canonicalOverride: seo.canonicalOverride ?? '',
    focusKeyphrase: seo.focusKeyphrase ?? '',
  }
}

export function entryOf(draft: TermDraft) {
  return {
    slug: draft.slug.trim(),
    description: draft.description || null,
    seo: {
      titleOverride: draft.titleOverride || null,
      description: draft.seoDescription || null,
      noindex: draft.noindex,
      canonicalOverride: draft.canonicalOverride || null,
      focusKeyphrase: draft.focusKeyphrase || null,
    },
  }
}

export function TermFields({ idPrefix, draft, onChange }: { idPrefix: string; draft: TermDraft; onChange: (draft: TermDraft) => void }) {
  const text = (key: Exclude<keyof TermDraft, 'noindex' | 'description'>, label: string) => (
    <div className="space-y-1">
      <Label htmlFor={`${idPrefix}-${key}`}>{label}</Label>
      <Input id={`${idPrefix}-${key}`} value={draft[key]} onChange={(event) => onChange({ ...draft, [key]: event.target.value })} />
    </div>
  )
  return (
    <>
      {text('slug', 'Address part (slug)')}
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-description`}>Description (HTML)</Label>
        <Textarea id={`${idPrefix}-description`} rows={4} value={draft.description} onChange={(event) => onChange({ ...draft, description: event.target.value })} />
      </div>
      {text('titleOverride', 'Search title')}
      {text('seoDescription', 'Search description')}
      {text('canonicalOverride', 'Canonical address')}
      {text('focusKeyphrase', 'Focus keyphrase')}
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="h-4 w-4" checked={draft.noindex} onChange={(event) => onChange({ ...draft, noindex: event.target.checked })} />
        Hidden from search engines
      </label>
    </>
  )
}
