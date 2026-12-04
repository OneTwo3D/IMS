'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2, SearchCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { verifyAbsentInAccounting } from '@/app/actions/accounting-verify-absent'
import type { VerifyAbsentCandidate } from '@/lib/domain/accounting/verify-absent-service'

/**
 * "Verify absent in the accounting system" - shown on the order, beside the delete refusal it resolves, to an Admin or Manager only.
 *
 * It lists the order's cancelled sales-invoice sync rows that an operator settled as not posted (or that were retired with no pre-call proof): the
 * rows that keep a hard delete refused. IMS asks the accounting system, read-only, for the invoice number the row's own request carries. Only a
 * definite "no such document" proves the row never posted and lets the order be deleted; a document that is found (even a voided or deleted one),
 * an error, a timeout or any other doubt records nothing. The server decides everything; this only carries the click.
 */
export function VerifyAbsentCard({ candidates }: { candidates: VerifyAbsentCandidate[] }) {
  const router = useRouter()
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)

  if (candidates.length === 0) return null

  async function verify(syncLogId: string) {
    setBusyId(syncLogId)
    setMessage(null)
    try {
      let result = await verifyAbsentInAccounting(syncLogId)
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await verifyAbsentInAccounting(syncLogId)
      if ('success' in result && result.success) {
        setMessage({ tone: 'ok', text: result.message })
        router.refresh()
      } else if ('error' in result) {
        setMessage({ tone: 'error', text: result.error })
      } else {
        setMessage({ tone: 'error', text: 'Your session needs to be re-verified before this can be recorded. Nothing was recorded.' })
      }
    } catch {
      setMessage({ tone: 'error', text: 'The server did not return a result. Reload and check the order before trying again; nothing is recorded unless the accounting system said the document does not exist.' })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <>
      {stepUpDialog}
      <Alert className="border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
        <SearchCheck className="h-4 w-4" />
        <AlertDescription>
          <div className="space-y-2">
            <p className="font-medium">Verify absent in the accounting system</p>
            <p className="text-xs">
              This order cannot be hard-deleted while a sales invoice sync row is unproven (an operator settled it as not posted, or it was retired with no proof
              that it never left). IMS can check: it asks the accounting system, read-only, whether a document with the invoice number below exists. If the answer
              is a definite &quot;no such document&quot;, the row is recorded as proven not posted (with your name and the time) and the order can be deleted.
              If a document is found - including a voided or deleted one - or the accounting system cannot be reached or does not answer clearly, nothing is recorded.
              Needs the accounting connection to be live.
            </p>
            <ul className="space-y-1 text-xs">
              {candidates.map((candidate) => (
                <li key={candidate.syncLogId} className="flex items-center gap-2">
                  <span>
                    <span className="font-medium uppercase">{candidate.connector}</span> invoice number <span className="font-mono">{candidate.invoiceNumber}</span>
                    {' '}({candidate.standing === 'ASSERTED_NOT_POSTED' ? 'settled by an operator as not posted' : 'retired with no pre-call proof'})
                  </span>
                  <Button variant="outline" size="sm" disabled={busyId !== null} onClick={() => verify(candidate.syncLogId)}>
                    {busyId === candidate.syncLogId ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
                    Verify absent
                  </Button>
                </li>
              ))}
            </ul>
            {message && (
              <p className={message.tone === 'ok' ? 'text-xs font-medium' : 'text-xs text-destructive'}>{message.text}</p>
            )}
          </div>
        </AlertDescription>
      </Alert>
    </>
  )
}
