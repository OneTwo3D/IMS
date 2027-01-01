'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { List, Pencil, Plus, Trash2 } from 'lucide-react'

import { deleteAttribute, deleteAttributeValue, saveAttribute, saveAttributeValue } from '@/app/actions/product-taxonomy'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { ToneBadge } from '@/components/ui/status-badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { SHOP_LOCALES, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { AttributeType, AttributeView, SwatchKind } from '@/lib/domain/product-master/taxonomy/attributes'

import { LocaleTabs } from './locale-tabs'
import { attributeDraftOf, attributeInputOf, valueDraftOf, valueInputOf, type AttributeDraft, type ValueDraft } from './payloads'

const TYPE_NAMES: Record<AttributeType, string> = { list: 'List of values', text: 'Text', number: 'Number', yes_no: 'Yes or no', product: 'Link to a product' }
const SWATCH_NAMES: Record<SwatchKind, string> = { none: 'No swatch', colour: 'Colour', image: 'Picture' }

type Labels = Partial<Record<ShopLocale, string>>

const NEW_ATTRIBUTE: AttributeDraft = { code: '', label: {}, type: 'list', unit: '', usedForVariations: false, filterable: false, swatchKind: 'none', position: '0' }
const NEW_VALUE: ValueDraft = { code: '', label: {}, swatchHex: '', position: '0' }

function LabelTabs({ idPrefix, label, onChange }: { idPrefix: string; label: Labels; onChange: (label: Labels) => void }) {
  const [locale, setLocale] = useState<ShopLocale>('en')
  // As the dialog was opened: what differs from it is not saved.
  const [stored] = useState(label)
  const marks = Object.fromEntries(SHOP_LOCALES.map((entry) => [entry, { missing: !label[entry], unsaved: (label[entry] ?? '') !== (stored[entry] ?? '') }]))
  return (
    <LocaleTabs locale={locale} onChange={setLocale} marks={marks}>
      {(entry) => (
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-label-${entry}`}>Label</Label>
          <Input id={`${idPrefix}-label-${entry}`} value={label[entry] ?? ''} onChange={(event) => onChange({ ...label, [entry]: event.target.value })} />
        </div>
      )}
    </LocaleTabs>
  )
}

function TextField({ id, label, value, onChange, type = 'text' }: { id: string; label: string; value: string; onChange: (value: string) => void; type?: string }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type={type} value={value} onChange={(event) => onChange(event.target.value)} />
    </div>
  )
}

export function AttributesTable({ attributes }: { attributes: AttributeView[] }) {
  const router = useRouter()
  const [editing, setEditing] = useState<AttributeDraft | null>(null)
  const [valuesOf, setValuesOf] = useState<string | null>(null)
  const [value, setValue] = useState<ValueDraft | null>(null)
  const [deleting, setDeleting] = useState<{ kind: 'attribute' | 'value'; id: string; name: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const shown = attributes.find((attribute) => attribute.id === valuesOf)

  function run(action: () => Promise<{ ok: boolean; message?: string }>, done: () => void) {
    setError(null)
    startTransition(async () => {
      const result = await action()
      if (!result.ok) return setError(result.message ?? 'Not saved.')
      done()
      router.refresh()
    })
  }

  const save = () => {
    const input = attributeInputOf(editing!)
    if (!input.ok) return setError(input.message)
    run(() => saveAttribute(input.value), () => setEditing(null))
  }
  const saveValue = () => {
    const input = valueInputOf(value!, valuesOf!)
    if (!input.ok) return setError(input.message)
    run(() => saveAttributeValue(input.value), () => setValue(null))
  }
  const remove = () => run(
    () => (deleting!.kind === 'attribute' ? deleteAttribute(deleting!.id) : deleteAttributeValue(deleting!.id)),
    () => setDeleting(null),
  )
  const ask = (kind: 'attribute' | 'value', id: string, name: string) => { setError(null); setDeleting({ kind, id, name }) }

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <Button size="sm" onClick={() => { setError(null); setEditing(NEW_ATTRIBUTE) }}><Plus className="mr-1 h-3.5 w-3.5" />New attribute</Button>
      </div>
      {attributes.length === 0 ? <p className="text-sm text-muted-foreground">No attributes yet.</p> : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Attribute</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Used for</TableHead>
              <TableHead className="text-right">Products</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {attributes.map((attribute) => (
              <TableRow key={attribute.id}>
                <TableCell>{attribute.label.en} <span className="text-xs text-muted-foreground">{attribute.code}</span></TableCell>
                <TableCell>{TYPE_NAMES[attribute.type]}{attribute.unit ? ` (${attribute.unit})` : ''}</TableCell>
                <TableCell>{[attribute.usedForVariations ? 'variations' : null, attribute.filterable ? 'filters' : null].filter(Boolean).join(', ')}</TableCell>
                <TableCell className="text-right tabular-nums">{attribute.productCount}</TableCell>
                <TableCell className="text-right">
                  {attribute.type === 'list' ? (
                    <Button size="icon" variant="ghost" aria-label={`Values of ${attribute.label.en}`} onClick={() => { setError(null); setValue(null); setValuesOf(attribute.id) }}><List className="h-3.5 w-3.5" /></Button>
                  ) : null}
                  <Button size="icon" variant="ghost" aria-label={`Edit ${attribute.label.en}`} onClick={() => { setError(null); setEditing(attributeDraftOf(attribute)) }}><Pencil className="h-3.5 w-3.5" /></Button>
                  <Button size="icon" variant="ghost" className="text-destructive" aria-label={`Delete ${attribute.label.en}`} onClick={() => ask('attribute', attribute.id, attribute.code)}><Trash2 className="h-3.5 w-3.5" /></Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <Dialog open={editing !== null} onOpenChange={(next) => { if (!next) setEditing(null) }}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing?.id ? 'Edit attribute' : 'New attribute'}</DialogTitle>
            <DialogDescription>Code, type and use for variations are fixed once a product uses the attribute.</DialogDescription>
          </DialogHeader>
          {editing ? (
            <>
              <TextField id="attribute-code" label="Code" value={editing.code} onChange={(code) => setEditing({ ...editing, code })} />
              <LabelTabs idPrefix="attribute" label={editing.label} onChange={(label) => setEditing({ ...editing, label })} />
              <div className="space-y-1">
                <Label htmlFor="attribute-type">Type</Label>
                <Select id="attribute-type" value={editing.type} onChange={(event) => setEditing({ ...editing, type: event.target.value as AttributeType })}>
                  {Object.entries(TYPE_NAMES).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
                </Select>
              </div>
              {editing.type === 'number' ? <TextField id="attribute-unit" label="Unit (optional)" value={editing.unit} onChange={(unit) => setEditing({ ...editing, unit })} /> : null}
              {editing.type === 'list' ? (
                <div className="space-y-1">
                  <Label htmlFor="attribute-swatch">Swatch</Label>
                  <Select id="attribute-swatch" value={editing.swatchKind} onChange={(event) => setEditing({ ...editing, swatchKind: event.target.value as SwatchKind })}>
                    {Object.entries(SWATCH_NAMES).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
                  </Select>
                </div>
              ) : null}
              <TextField id="attribute-position" label="Position" type="number" value={editing.position} onChange={(position) => setEditing({ ...editing, position })} />
              {editing.type === 'list' ? (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" className="h-4 w-4" checked={editing.usedForVariations} onChange={(event) => setEditing({ ...editing, usedForVariations: event.target.checked })} />
                  Used for variations
                </label>
              ) : null}
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" className="h-4 w-4" checked={editing.filterable} onChange={(event) => setEditing({ ...editing, filterable: event.target.checked })} />
                Offered as a filter in the shop
              </label>
            </>
          ) : null}
          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
          <DialogFooter showCloseButton>
            <Button disabled={pending} onClick={save}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={shown !== undefined} onOpenChange={(next) => { if (!next) setValuesOf(null) }}>
        <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Values of {shown?.label.en}</DialogTitle>
            <DialogDescription>A picture swatch cannot be uploaded yet and shows as missing.</DialogDescription>
          </DialogHeader>
          {shown ? (
            <>
              <ul className="divide-y rounded-md border">
                {shown.values.map((row) => (
                  <li key={row.id} className="flex items-center gap-2 px-2 py-1 text-sm">
                    {row.swatchHex ? <span aria-hidden="true" className="h-4 w-4 rounded border" style={{ backgroundColor: row.swatchHex }} /> : null}
                    <span className="flex-1">{row.label.en} <span className="text-xs text-muted-foreground">{row.code}{row.swatchHex ? ` ${row.swatchHex}` : ''}</span></span>
                    {row.swatchMissing ? <ToneBadge tone="warning">Swatch missing</ToneBadge> : null}
                    <span className="tabular-nums text-muted-foreground">{row.productCount}</span>
                    <Button size="icon" variant="ghost" aria-label={`Edit ${row.label.en}`} onClick={() => { setError(null); setValue(valueDraftOf(row)) }}><Pencil className="h-3.5 w-3.5" /></Button>
                    <Button size="icon" variant="ghost" className="text-destructive" aria-label={`Delete ${row.label.en}`} onClick={() => ask('value', row.id, row.code)}><Trash2 className="h-3.5 w-3.5" /></Button>
                  </li>
                ))}
                {shown.values.length === 0 ? <li className="px-2 py-2 text-sm text-muted-foreground">No values yet.</li> : null}
              </ul>
              {value ? (
                <div className="space-y-3 rounded-md border p-3">
                  <TextField id="value-code" label="Code" value={value.code} onChange={(code) => setValue({ ...value, code })} />
                  <LabelTabs idPrefix="value" label={value.label} onChange={(label) => setValue({ ...value, label })} />
                  {shown.swatchKind === 'colour' ? <TextField id="value-hex" label="Colour (#rrggbb)" value={value.swatchHex} onChange={(swatchHex) => setValue({ ...value, swatchHex })} /> : null}
                  <TextField id="value-position" label="Position" type="number" value={value.position} onChange={(position) => setValue({ ...value, position })} />
                  {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                  <div className="flex justify-end gap-2">
                    <Button variant="outline" onClick={() => setValue(null)}>Cancel</Button>
                    <Button disabled={pending} onClick={saveValue}>Save value</Button>
                  </div>
                </div>
              ) : (
                <Button size="sm" variant="outline" onClick={() => { setError(null); setValue(NEW_VALUE) }}><Plus className="mr-1 h-3.5 w-3.5" />New value</Button>
              )}
            </>
          ) : null}
          <DialogFooter showCloseButton />
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(next) => { if (!next) setDeleting(null) }}
        title={`Delete ${deleting?.name ?? ''}?`}
        description={<p>It is removed for good. What products use is not deleted.</p>}
        confirmLabel="Delete"
        destructive
        pending={pending}
        error={error}
        onConfirm={remove}
      />
    </div>
  )
}
