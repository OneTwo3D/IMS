import type { TransferRow } from '@/app/actions/transfers'

/** Says that a transfer is a parcel packed with the handheld scanner, with its courier and tracking number. */
export function ScannerParcelNote({ transfer }: { transfer: Pick<TransferRow, 'scannerParcel' | 'courier' | 'trackingNumber'> }) {
  if (!transfer.scannerParcel) return null
  return (
    <p className="text-xs text-muted-foreground">
      Scanner parcel.
      {transfer.courier ? ` Courier: ${transfer.courier}.` : ''}
      {transfer.trackingNumber ? <> Tracking number: <span className="font-mono">{transfer.trackingNumber}</span></> : null}
    </p>
  )
}
