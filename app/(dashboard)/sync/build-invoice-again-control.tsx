'use client'

import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { buildSalesInvoiceAgain } from '@/app/actions/accounting-sync'
import { buildAgainMessage } from '@/lib/domain/sales/invoice-rebuild-message'

/**
 * "Build again" beside Retry on a failed sales invoice row, shown only for a row the server marked as buildable. Retry re-sends the stored invoice; this replaces it
 * with one built from the order as it is now, under the settings now in force. The server asks the same question again before it does anything.
 */
export function BuildInvoiceAgainControl({ syncLogId, attemptRevision, disabled, onDone }: { syncLogId: string; attemptRevision: number; /** Another action on the row is running. */ disabled?: boolean; onDone: (message: string) => void }) {
  const [open, setOpen] = useState(false)
  const [building, setBuilding] = useState(false)

  async function handleBuild() {
    setBuilding(true)
    try {
      onDone(await buildAgainMessage(() => buildSalesInvoiceAgain(syncLogId, attemptRevision)))
    } finally {
      setBuilding(false)
      setOpen(false)
    }
  }

  return (
    <>
      <Button variant="outline" size="sm" className="h-7 px-2 text-xs" title="Build the invoice again from the order, under the settings now in force" disabled={disabled} onClick={() => setOpen(true)}>
        Build again
      </Button>
      {open && (
        <Dialog open onOpenChange={(next) => { if (!building) setOpen(next) }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Build this invoice again from the order?</DialogTitle>
              <DialogDescription>
                IMS replaces this failed invoice with a new one, built from the order under the settings now in force, and queues it to be sent to Xero. It keeps the
                same invoice number and date. Use Retry instead to send the stored invoice unchanged.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setOpen(false)} disabled={building}>Cancel</Button>
              <Button onClick={handleBuild} disabled={building || disabled}>
                {building && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                Build again and send
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}
