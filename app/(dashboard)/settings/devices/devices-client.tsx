'use client'

import { useEffect, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2, QrCode } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Switch } from '@/components/ui/switch'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { createPairingCode, revokeMobileDevice, setMobileDeviceRequirePin } from '@/app/actions/mobile-devices'
import { useStepUpReauth, isFreshAuthFailure, type MaybeFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { ScannerPinForm } from '@/components/profile/scanner-pin'
import { useFormatDateTime } from '@/components/providers/timezone-provider'

type DeviceRow = { id: string; name: string; pairedBy: string; lastSeenAt: string | null; revokedAt: string | null; requirePin: boolean; expiry: 'active' | 'unused' | 'too_old'; idle: boolean }

// The limits are PAIRING_UNUSED_LIMIT_DAYS and PAIRING_MAX_AGE_DAYS in lib/mobile/device-auth.ts (server-only module).
const EXPIRY_REASON = { unused: 'Not used for more than 30 days.', too_old: 'Paired more than 365 days ago.' }
type Pairing = { code: string; qrDataUrl: string; expiresAt: string }

export function DevicesClient({ devices, apiEnabled, pinLocked }: { devices: DeviceRow[]; apiEnabled: boolean; pinLocked: boolean }) {
  const router = useRouter()
  const formatDateTime = useFormatDateTime()
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [pending, startTransition] = useTransition()
  const [pairing, setPairing] = useState<Pairing | null>(null)
  const [secondsLeft, setSecondsLeft] = useState(0)
  const [error, setError] = useState('')
  const [pinOffDevice, setPinOffDevice] = useState<DeviceRow | null>(null)

  useEffect(() => {
    if (!pairing) return
    const tick = () => setSecondsLeft(Math.max(0, Math.round((new Date(pairing.expiresAt).getTime() - Date.now()) / 1000)))
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [pairing])

  const runFresh = async <T,>(action: () => Promise<T>): Promise<T> => {
    let result = await action()
    if (isFreshAuthFailure(result as MaybeFreshAuthFailure) && (await promptReauth())) result = await action()
    return result
  }

  const onPair = () => startTransition(async () => {
    setError('')
    const result = await runFresh(() => createPairingCode())
    if (result.ok) setPairing({ code: result.code, qrDataUrl: result.qrDataUrl, expiresAt: result.expiresAt })
    else { setPairing(null); setError(result.message) }
  })

  const onRevoke = (id: string) => startTransition(async () => {
    setError('')
    const result = await runFresh(() => revokeMobileDevice(id))
    if (!result.ok) setError('Could not revoke the scanner.')
    router.refresh()
  })

  const changeRequirePin = (id: string, requirePin: boolean) => startTransition(async () => {
    setError('')
    const result = await runFresh(() => setMobileDeviceRequirePin(id, requirePin))
    if (!result.ok) setError('Could not change the PIN setting.')
    router.refresh()
  })

  const expired = pairing !== null && secondsLeft === 0

  return (
    <div className="space-y-8">
      {stepUpDialog}
      <ConfirmDialog
        open={pinOffDevice !== null}
        onOpenChange={(open) => { if (!open) setPinOffDevice(null) }}
        title={`Stop asking for a PIN on ${pinOffDevice?.name ?? ''}?`}
        description={
          <>
            <p>Anyone holding this scanner will be able to book and scrap stock in {pinOffDevice?.pairedBy}&apos;s name, without a PIN.</p>
            <p>It acts with at most the Warehouse role. You can switch the PIN back on at any time.</p>
          </>
        }
        confirmLabel="Turn PIN off"
        destructive
        onConfirm={() => {
          const device = pinOffDevice
          setPinOffDevice(null)
          if (device) changeRequirePin(device.id, false)
        }}
      />
      {!apiEnabled && (
        <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
          The scanner API is switched off, so scanners cannot pair or connect yet. It is turned on by an administrator with the command line (mobile_api_enabled).
        </p>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-medium">Paired scanners</h2>
          <Button onClick={onPair} disabled={pending}>
            {pending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <QrCode className="mr-2 h-4 w-4" />}
            Pair a scanner
          </Button>
        </div>

        {pairing && (
          <div className="flex flex-wrap items-center gap-6 rounded-md border p-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={pairing.qrDataUrl} alt="Pairing QR code" width={200} height={200} className={expired ? 'opacity-30' : ''} />
            <div className="space-y-1">
              <p className="text-sm text-muted-foreground">Scan this with the scanner app, or type the code.</p>
              <p className="font-mono text-2xl tracking-widest">{pairing.code}</p>
              <p className="text-sm">{expired ? 'This code has expired. Pair again for a new one.' : `Expires in ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`}</p>
            </div>
          </div>
        )}

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Paired by</TableHead>
              <TableHead>Last used</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Ask for a PIN</TableHead>
              <TableHead><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {devices.length === 0 && (
              <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground">No scanners paired yet.</TableCell></TableRow>
            )}
            {devices.map((device) => (
              <TableRow key={device.id}>
                <TableCell>{device.name}</TableCell>
                <TableCell>{device.pairedBy}</TableCell>
                <TableCell>{device.lastSeenAt ? formatDateTime(device.lastSeenAt) : 'Never'}</TableCell>
                <TableCell>
                  {device.revokedAt ? `Revoked ${formatDateTime(device.revokedAt)}` : device.expiry !== 'active' ? (
                    <>
                      <span className="text-destructive">Expired, pair it again</span>
                      <span className="block text-xs text-muted-foreground">{EXPIRY_REASON[device.expiry]}</span>
                    </>
                  ) : (
                    <>
                      Active
                      {device.idle && <span className="block text-xs text-amber-700 dark:text-amber-300">Not used for more than 7 days</span>}
                    </>
                  )}
                </TableCell>
                <TableCell>
                  {!device.revokedAt && device.expiry === 'active' && (
                    <Switch
                      aria-label={`Ask for a PIN on ${device.name}`}
                      checked={device.requirePin}
                      disabled={pending}
                      onCheckedChange={(next) => { if (next) changeRequirePin(device.id, true); else setPinOffDevice(device) }}
                    />
                  )}
                </TableCell>
                <TableCell className="text-right">
                  {!device.revokedAt && (
                    <Button variant="outline" size="sm" disabled={pending} onClick={() => onRevoke(device.id)}>Revoke</Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>

      <ScannerPinForm locked={pinLocked} />
    </div>
  )
}
