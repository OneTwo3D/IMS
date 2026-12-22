'use client'

import { useState, useTransition } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { setMobilePin } from '@/app/actions/mobile-devices'
import { useStepUpReauth, isFreshAuthFailure, type MaybeFreshAuthFailure } from '@/components/auth/use-step-up-reauth'

/** The signed-in user's own scanner PIN. Shown on Profile (every internal user) and on Settings > Scanners. */
export function ScannerPinForm() {
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [pending, startTransition] = useTransition()
  const [pin, setPin] = useState('')
  const [message, setMessage] = useState('')

  const onSetPin = () => startTransition(async () => {
    setMessage('')
    let result = await setMobilePin(pin)
    if (isFreshAuthFailure(result as MaybeFreshAuthFailure) && (await promptReauth())) result = await setMobilePin(pin)
    if (result.ok) { setPin(''); setMessage('PIN saved.') }
    else setMessage('message' in result && result.message ? result.message : 'Could not save the PIN.')
  })

  return (
    <section className="max-w-sm space-y-3">
      {stepUpDialog}
      <h2 className="text-lg font-medium">Set scanner PIN</h2>
      <p className="text-sm text-muted-foreground">
        A scanner accepts only the PIN of the person who paired it, and only administrators can pair one. With your PIN you sign in on a scanner you paired and act with your own role instead of the scanner default (Warehouse). A scanner with &quot;Ask for a PIN&quot; off ignores PIN sign-in. 6 to 12 digits, not all the same and not a straight run. Setting a new PIN signs you out of scanners.
      </p>
      <Label htmlFor="mobile-pin">New PIN</Label>
      <Input id="mobile-pin" type="password" inputMode="numeric" autoComplete="new-password" value={pin} onChange={(event) => setPin(event.target.value)} />
      <Button onClick={onSetPin} disabled={pending || pin.length === 0}>Save PIN</Button>
      {message && <p role="status" className="text-sm">{message}</p>}
    </section>
  )
}
