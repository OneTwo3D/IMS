'use client'

import { useState } from 'react'
import { Pencil, Trash2, Plus, Check, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import {
  createAdjustmentReason,
  updateAdjustmentReason,
  deleteAdjustmentReason,
  type AdjustmentReason,
  type AccountCodeOption,
} from '@/app/actions/settings'
import { ADJUSTMENT_REASON_DIRECTIONS, ADJUSTMENT_REASON_DIRECTION_LABELS, type AdjustmentReasonDirection } from '@/lib/domain/inventory/adjustment-reason-direction'

type Props = { reasons: AdjustmentReason[]; accountCodes: AccountCodeOption[]; showAccountCode?: boolean }

// ---------------------------------------------------------------------------
// Shared reason form fields (controlled)
// ---------------------------------------------------------------------------

type FieldState = { name: string; accountCode: string; sortOrder: number; active: boolean; direction: AdjustmentReasonDirection }

function ReasonFields({
  fields,
  onChange,
  error,
  accountCodes,
  showAccountCode,
}: {
  fields: FieldState
  onChange: (f: FieldState) => void
  error?: string
  accountCodes: AccountCodeOption[]
  showAccountCode: boolean
}) {
  function set<K extends keyof FieldState>(k: K, v: FieldState[K]) {
    onChange({ ...fields, [k]: v })
  }
  return (
    <div className={`grid gap-2 items-end flex-1 ${showAccountCode ? 'grid-cols-[1fr_auto_auto_auto_auto]' : 'grid-cols-[1fr_auto_auto_auto]'}`}>
      <div className="space-y-1 min-w-0">
        <Label className="text-xs">Name *</Label>
        <Input
          value={fields.name}
          onChange={(e) => set('name', e.target.value)}
          placeholder="e.g. Cycle count correction"
          className="h-7 text-xs"
          required
        />
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>
      {showAccountCode && (
        <div className="space-y-1 w-48">
          <Label className="text-xs">Account Code</Label>
          {accountCodes.length > 0 ? (
            <select
              value={fields.accountCode}
              onChange={(e) => set('accountCode', e.target.value)}
              className="h-7 text-xs border border-input rounded-md px-2 w-full bg-background"
            >
              <option value="">— None —</option>
              {accountCodes.map((ac) => (
                <option key={ac.code} value={ac.code}>
                  {ac.code} — {ac.name}
                </option>
              ))}
            </select>
          ) : (
            <Input
              value={fields.accountCode}
              onChange={(e) => set('accountCode', e.target.value)}
              placeholder="e.g. 310"
              className="h-7 text-xs"
            />
          )}
        </div>
      )}
      <div className="space-y-1 w-32">
        <Label className="text-xs">Stock effect</Label>
        <select
          aria-label="Stock effect"
          value={fields.direction}
          onChange={(e) => set('direction', e.target.value as AdjustmentReasonDirection)}
          className="h-7 text-xs border border-input rounded-md px-2 w-full bg-background"
        >
          {ADJUSTMENT_REASON_DIRECTIONS.map((d) => (
            <option key={d} value={d}>{ADJUSTMENT_REASON_DIRECTION_LABELS[d]}</option>
          ))}
        </select>
      </div>
      <div className="space-y-1 w-20">
        <Label className="text-xs">Sort Order</Label>
        <Input
          type="number"
          value={fields.sortOrder}
          onChange={(e) => set('sortOrder', Number(e.target.value))}
          className="h-7 text-xs"
        />
      </div>
      <div className="space-y-1 w-20">
        <Label className="text-xs">Active</Label>
        <select
          value={fields.active ? 'true' : 'false'}
          onChange={(e) => set('active', e.target.value === 'true')}
          className="h-7 text-xs border border-input rounded-md px-2 w-full bg-background"
        >
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Edit form
// ---------------------------------------------------------------------------

function EditForm({
  reason,
  onSaved,
  onCancel,
  accountCodes,
  showAccountCode,
}: {
  reason: AdjustmentReason
  onSaved: (updated: AdjustmentReason) => void
  onCancel: () => void
  accountCodes: AccountCodeOption[]
  showAccountCode: boolean
}) {
  const [fields, setFields] = useState<FieldState>({
    name: reason.name,
    accountCode: reason.accountCode ?? '',
    sortOrder: reason.sortOrder,
    active: reason.active,
    direction: reason.direction,
  })
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function handleSave() {
    if (!fields.name.trim()) { setError('Name is required'); return }
    setPending(true)
    setError('')
    const result = await updateAdjustmentReason(reason.id, fields)
    setPending(false)
    if (result.success && result.item) {
      onSaved(result.item)
    } else {
      setError(result.message ?? Object.values(result.errors ?? {}).flat()[0] ?? 'Failed to save.')
    }
  }

  return (
    <TableRow className="bg-muted/30">
      <TableCell colSpan={showAccountCode ? 6 : 5} className="py-3 px-2">
        <div className="flex gap-2 items-end">
          <ReasonFields fields={fields} onChange={setFields} error={error} accountCodes={accountCodes} showAccountCode={showAccountCode} />
          <div className="flex gap-1 pb-0.5">
            <Button type="button" size="icon" disabled={pending} onClick={handleSave} title="Save" className="h-7 w-7">
              <Check className="h-3.5 w-3.5" />
            </Button>
            <Button type="button" variant="outline" size="icon" onClick={onCancel} title="Cancel" className="h-7 w-7">
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </TableCell>
    </TableRow>
  )
}

// ---------------------------------------------------------------------------
// Display row
// ---------------------------------------------------------------------------

function ReasonRow({
  reason,
  onUpdated,
  onDeleted,
  accountCodes,
  showAccountCode,
}: {
  reason: AdjustmentReason
  onUpdated: (updated: AdjustmentReason) => void
  onDeleted: (id: string) => void
  accountCodes: AccountCodeOption[]
  showAccountCode: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [deleting, setDeleting] = useState(false)

  async function handleDelete() {
    if (!confirm(`Delete reason "${reason.name}"?`)) return
    setDeleting(true)
    const result = await deleteAdjustmentReason(reason.id)
    if (result.error) {
      alert(result.error)
      setDeleting(false)
    } else {
      onDeleted(reason.id)
    }
  }

  if (editing) {
    return (
      <EditForm
        reason={reason}
        onSaved={(updated) => { onUpdated(updated); setEditing(false) }}
        onCancel={() => setEditing(false)}
        accountCodes={accountCodes}
        showAccountCode={showAccountCode}
      />
    )
  }

  // Resolve display name for account code
  const acMatch = reason.accountCode ? accountCodes.find((ac) => ac.code === reason.accountCode) : null
  const acDisplay = acMatch ? `${acMatch.code} — ${acMatch.name}` : reason.accountCode

  return (
    <TableRow>
      <TableCell className="text-sm">{reason.name}</TableCell>
      {showAccountCode && (
        <TableCell className="text-sm font-mono text-muted-foreground">
          {acDisplay ?? <span className="text-muted-foreground">—</span>}
        </TableCell>
      )}
      <TableCell className="text-sm">{ADJUSTMENT_REASON_DIRECTION_LABELS[reason.direction]}</TableCell>
      <TableCell className="text-sm text-center">{reason.sortOrder}</TableCell>
      <TableCell className="text-sm text-center">
        <span className={reason.active ? 'text-green-600' : 'text-muted-foreground'}>
          {reason.active ? 'Yes' : 'No'}
        </span>
      </TableCell>
      <TableCell className="text-right">
        <div className="flex items-center justify-end gap-1">
          <Button aria-label={`Edit reason ${reason.name}`} variant="ghost" size="icon" onClick={() => setEditing(true)} title="Edit">
            <Pencil className="h-3.5 w-3.5" />
          </Button>
          <Button aria-label={`Delete reason ${reason.name}`} variant="ghost" size="icon" onClick={handleDelete} disabled={deleting}
            title="Delete" className="text-destructive hover:text-destructive">
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </TableCell>
    </TableRow>
  )
}

// ---------------------------------------------------------------------------
// Add row
// ---------------------------------------------------------------------------

const emptyFields: FieldState = { name: '', accountCode: '', sortOrder: 0, active: true, direction: 'BOTH' }

function AddReasonRow({
  onAdded,
  accountCodes,
  showAccountCode,
}: {
  onAdded: (item: AdjustmentReason) => void
  accountCodes: AccountCodeOption[]
  showAccountCode: boolean
}) {
  const [open, setOpen] = useState(false)
  const [fields, setFields] = useState<FieldState>(emptyFields)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function handleSave() {
    if (!fields.name.trim()) { setError('Name is required'); return }
    setPending(true)
    setError('')
    try {
      const result = await createAdjustmentReason(fields)
      setPending(false)
      if (result.success && result.item) {
        onAdded(result.item)
        setFields(emptyFields)
        setOpen(false)
      } else {
        setError(result.message ?? Object.values(result.errors ?? {}).flat()[0] ?? 'Failed to save.')
      }
    } catch (e) {
      setPending(false)
      setError('Failed to save: ' + String(e))
    }
  }

  if (!open) {
    return (
      <TableRow>
        <TableCell colSpan={showAccountCode ? 6 : 5} className="pt-3">
          <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
            <Plus className="h-3.5 w-3.5 mr-1" />
            Add Reason
          </Button>
        </TableCell>
      </TableRow>
    )
  }

  return (
    <TableRow className="bg-muted/30">
      <TableCell colSpan={showAccountCode ? 6 : 5} className="py-3 px-2">
        <div className="flex gap-2 items-end">
          <ReasonFields fields={fields} onChange={setFields} error={error} accountCodes={accountCodes} showAccountCode={showAccountCode} />
          <div className="flex gap-1 pb-0.5">
            <Button type="button" size="icon" disabled={pending} onClick={handleSave} title="Save" className="h-7 w-7">
              <Check className="h-3.5 w-3.5" />
            </Button>
            <Button type="button" variant="outline" size="icon" onClick={() => { setOpen(false); setFields(emptyFields) }} title="Cancel" className="h-7 w-7">
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </TableCell>
    </TableRow>
  )
}

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

export function AdjustmentReasonsTable({ reasons: initial, accountCodes, showAccountCode = true }: Props) {
  const [reasons, setReasons] = useState(initial)

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="text-xs">Reason Name</TableHead>
          {showAccountCode && <TableHead className="text-xs">Account Code</TableHead>}
          <TableHead className="text-xs w-32">Stock effect</TableHead>
          <TableHead className="text-xs text-center w-24">Sort</TableHead>
          <TableHead className="text-xs text-center w-20">Active</TableHead>
          <TableHead className="w-20"><span className="sr-only">Actions</span></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {reasons.length === 0 && (
          <TableRow>
            <TableCell colSpan={showAccountCode ? 6 : 5} className="py-4 text-sm text-muted-foreground text-center">
              No reasons configured yet.
            </TableCell>
          </TableRow>
        )}
        {reasons.map((r) => (
          <ReasonRow
            key={r.id}
            reason={r}
            onUpdated={(updated) => setReasons((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))}
            onDeleted={(id) => setReasons((prev) => prev.filter((x) => x.id !== id))}
            accountCodes={accountCodes}
            showAccountCode={showAccountCode}
          />
        ))}
        <AddReasonRow onAdded={(item) => setReasons((prev) => [...prev, item])} accountCodes={accountCodes} showAccountCode={showAccountCode} />
      </TableBody>
    </Table>
  )
}
