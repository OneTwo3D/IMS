'use client'

import { useEffect, useState, useTransition } from 'react'
import { Loader2, QrCode } from 'lucide-react'
import { createScannerAppLinkQr } from '@/app/actions/scanner-app'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import type { ScannerAppDownload as ScannerApp } from '@/lib/mobile/app-download'

export function ScannerAppDownload({ app }: { app: ScannerApp | null }) {
  const [pending, startTransition] = useTransition()
  // The deadline is counted from when the answer arrived, so a wrong clock on this computer does not matter.
  const [qr, setQr] = useState<{ dataUrl: string; deadline: number } | null>(null)
  const [expired, setExpired] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!qr) return
    const timer = setInterval(() => { if (Date.now() >= qr.deadline) setExpired(true) }, 1000)
    return () => clearInterval(timer)
  }, [qr])

  const onShowQr = () => startTransition(async () => {
    setError('')
    try {
      const result = await createScannerAppLinkQr()
      setExpired(false)
      if (result.ok) setQr({ dataUrl: result.qrDataUrl, deadline: Date.now() + result.validForSeconds * 1000 })
      else { setQr(null); setError(result.message) }
    } catch {
      setQr(null)
      setError('Could not make a QR code. Reload the page and try again.')
    }
  })

  return (
    <section className="space-y-2 rounded-lg border p-4">
      <h2 className="text-lg font-medium">Scanner app</h2>
      {app ? (
        <>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span>Version {app.version} ({(app.size / (1024 * 1024)).toFixed(1)} MB)</span>
            {/* A plain anchor: next/link would prefetch the file. */}
            <a href="/api/scanner-app" className={buttonVariants({ variant: 'outline', size: 'sm' })}>Download</a>
            <Button type="button" variant="outline" size="sm" onClick={onShowQr} disabled={pending}>
              {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <QrCode className="h-4 w-4" />}
              Show QR code
            </Button>
          </div>
          <p className="text-sm text-muted-foreground">
            Use the QR code, or open this page in the scanner&apos;s browser and sign in, or download the file here and copy it to the scanner by USB.
          </p>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {qr && (expired ? (
            <p role="status" className="text-sm">This QR code has expired. Press Show QR code for a new one.</p>
          ) : (
            <div className="flex flex-wrap items-center gap-6 rounded-md border p-4">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={qr.dataUrl} alt="QR code to download the scanner app" width={200} height={200} />
              <p className="max-w-sm text-sm">
                Scan this with the device&apos;s camera to download the app; no sign-in is needed. On a Zebra scanner use the camera app,
                not the scan trigger. It is valid for 15 minutes. Android
                asks you to allow installing apps from the browser. This is not the pairing code: to pair, use Pair a scanner.
              </p>
            </div>
          ))}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">No scanner app has been uploaded to this server yet.</p>
      )}
    </section>
  )
}
