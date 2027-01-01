'use client'

import type { RefObject } from 'react'
import { AlertTriangle } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

type Props = {
  editing: boolean
  carriers: string[]
  carrier: string
  onCarrierChange: (value: string) => void
  tracking: string
  onTrackingChange: (value: string) => void
  /** The number already on the parcel, which shipping with an empty field keeps. */
  savedTracking: string | null
  trackingRef?: RefObject<HTMLInputElement | null>
  /** Enter in the tracking field (a barcode scanner ends with it). */
  onEnter: () => void
}

/** What the dialog says before a parcel is confirmed or saved with an empty tracking field, or null. */
export function noTrackingNotice(editing: boolean, tracking: string, savedTracking: string | null): string | null {
  if (tracking.trim()) return null
  if (editing) return 'No tracking number: saving leaves this parcel without one.'
  if (savedTracking) return `The field is empty: the parcel keeps the tracking number it already has, ${savedTracking}.`
  return 'No tracking number: this parcel will be recorded as shipped without one. You can add it later with Edit Tracking.'
}

export function ShipParcelFields({ editing, carriers, carrier, onCarrierChange, tracking, onTrackingChange, savedTracking, trackingRef, onEnter }: Props) {
  const notice = noTrackingNotice(editing, tracking, savedTracking)
  return (
    <>
      <div className="space-y-1.5">
        <Label htmlFor="ship-carrier">Carrier</Label>
        <select id="ship-carrier" value={carrier} onChange={(e) => onCarrierChange(e.target.value)} className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm">
          <option value="">Select carrier...</option>
          {carriers.map((c) => (<option key={c} value={c}>{c}</option>))}
        </select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="ship-tracking">Tracking Number</Label>
        <Input
          id="ship-tracking"
          ref={trackingRef}
          value={tracking}
          onChange={(e) => onTrackingChange(e.target.value)}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
            e.preventDefault()
            // An empty Enter (or a held key) confirms nothing: a parcel without a number is confirmed with the button.
            if (!e.repeat && e.currentTarget.value.trim()) onEnter()
          }}
          autoComplete="off"
          aria-describedby="ship-tracking-help"
          placeholder="Scan or type"
          className="h-9 text-sm font-mono"
        />
        <p id="ship-tracking-help" className="text-xs text-muted-foreground">Optional. Enter confirms once a number is in the field.</p>
        {notice && (
          <p role="status" className="flex items-start gap-1.5 rounded-md bg-warning-soft px-3 py-2 text-sm text-warning-ink">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{notice}
          </p>
        )}
      </div>
    </>
  )
}
