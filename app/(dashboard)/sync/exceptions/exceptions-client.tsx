'use client'

import { HelpLink } from '@/components/help/help-link'
import { HELP_TOPICS, sectionHelp, type HelpTarget } from '@/lib/help/help-topics'
import { formatMismatchAmount, PUSH_TOTAL_MISMATCH_OPERATOR_NOTE } from '@/lib/domain/wms/push-total-mismatch-note'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { Fragment, useState, useTransition } from 'react'
import {
  ACCOUNTING_POSTING_REFUSAL_CLEARING_LABEL,
  ACCOUNTING_POSTING_HAND_POST_CLAIM_DETAIL,
  ACCOUNTING_POSTING_HAND_POST_CLAIM_LONGEST_HELD_DETAIL,
  ACCOUNTING_POSTING_HAND_POST_CLAIM_SEARCH_HINT,
  ACCOUNTING_POSTING_HAND_POST_CLAIM_STALE_NOTE,
  ACCOUNTING_POSTING_REFUSAL_RESOLVED_DETAIL,
  ACCOUNTING_POSTING_REFUSAL_SECTION_DETAIL,
  UNMARK_HANDLED_WARNING,
  UNMARKED_TOAST,
  refundRowLabelSuffix,
  type RefundRowRef,
} from '@/lib/domain/accounting/posting-refusal-copy'
import {
  claimWarningFor,
  handPostInputOf,
  INCOMPLETE_HISTORY_BANNER,
  MARKED_TOAST,
  RELEASE_TOAST,
  TAKE_TOAST,
  markHandledWarningFor,
  releaseWarningFor,
  NOT_LOADED_HAND_POST_INPUT,
  type HandPostInput,
} from '@/lib/domain/accounting/hand-post-instruction'
import { POSTING_REFUSAL_NOTE_MAX_LENGTH } from '@/lib/domain/accounting/posting-refusal-kinds'
import Link from 'next/link'
import { ArrowLeft, CheckCircle2, Inbox, Loader2, PackageCheck, PencilLine, RotateCcw, Search, Split, XCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { FOLLOW_UP_OBLIGATION_OUTCOME_IS_UNKNOWN } from '@/lib/domain/accounting/follow-up-obligation-registry'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { isFreshAuthFailure, type MaybeFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { exceptionSection, type ExceptionSectionId } from '@/lib/domain/sync/exception-sections'
import { RowStatus, useRowActions } from './row-actions'
import { recordName, RecordRefLink } from './record-ref'
import type { RecordLinks } from '@/lib/domain/sync/record-links'
import { replayWmsOrderPush } from '@/app/actions/wms-order-push'
import {
  clearPennyMismatchFlag,
  clearDoublePostageFlag,
  dismissWithdrawnDispatch,
  confirmReopenedOrderFulfillableByIms,
  acknowledgeWmsAmendNotice,
  dismissWcHandLinkedStatusChange,
  claimAccountingPostingRefusalForHandPostingAction,
  closeRecordedRefundCreditNoteRefusalAction,
  listAccountingHandPostClaimsAction,
  markAccountingPostingRefusalHandledAction,
  unmarkAccountingPostingRefusalHandledAction,
  releaseAccountingPostingRefusalHandPostClaimAction,
  endHeldMaintenanceWindow,
  recordWithdrawnDespatch,
  runPostMaintenanceRecheckNow,
  replayDeadReceiptEvent,
  discardHeldUnknownAsnEvent,
  replayDeadWebhookEvent,
  replayDeadShoppingWebhookEvent,
  replayOutboxException,
  isolateUnresolvedDriftCohort,
  replayStuckDispatch,
  retryUnresolvedDriftCohort,
  repushMissingWmsOrder,
  recordRefundParkManually,
  confirmParkedRefundSettlesImsRefund,
  retryRefundSyncPark,
  recoverRefundSyncPark,
  acknowledgeRefundParkSettledOutsideIms,
  acknowledgeFeeRepaymentApplied,
  acknowledgeCreditNoteNotDuplicate,
  linkHandMadeOrderToBlockedWcOrder,
  previewHandMadeOrderLink,
  confirmCreditNoteIsThisRefunds,
  type ExceptionInboxData,
  type RefundParkAllocationInput,
  type RefundParkAllocationTarget,
  type RefundSyncParkRow,
} from '@/app/actions/sync-exceptions'
import { StatusBadge, ToneBadge } from '@/components/ui/status-badge'
import { statusSpec } from '@/lib/ui/status'

type Props = {
  /** Already narrowed to the inbox filters; the counts in `summary` are not. */
  data: ExceptionInboxData
  /** Set while a filter hides rows. */
  filtered?: boolean
  /** Sections with no rows of their own that the type filter hides. */
  hiddenSections?: ExceptionSectionId[]
}

/**
 * q66in.4.2: the exception inbox. Every section is a terminal failure state
 * that previously required knowing exactly where to look (or had no surface at
 * all). Each row keeps its original payload + idempotency key on replay.
 */
export function ExceptionsClient({ data, filtered = false, hiddenSections = [] }: Props) {
  const formatDateTime = useFormatDateTime()
  // One row's action disables that row only. `isPending` covers the reads of the hand-posting list and the order-link check.
  const { run, pending: rowPending, rows: rowState, withStepUp, stepUpDialog } = useRowActions()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')
  // o3d-51du: a bulk quarantine is not a one-click action. The first click arms
  // it and puts the affected orders under an explicit "these will be
  // quarantined" heading; only the second one writes.
  //
  // Keyed by the ELIGIBLE-set digest, not the connector (o3d-0gzr r2).
  // router.refresh() deliberately preserves useState, so a connector-keyed flag
  // stayed armed across a refresh — and the confirm button then rendered,
  // already armed, against whatever cohort came back. Keying it to the exact set
  // means any change to that set disarms it by construction.
  const [confirmingIsolate, setConfirmingIsolate] = useState<string | null>(null)
  // o3d-54p: which refund park (if any) has its recovery panel open. One at a time, and NEVER
  // pre-armed: the panel opens with no outcome chosen, so a stray click cannot assert anything.
  const [recoveringParkId, setRecoveringParkId] = useState<string | null>(null)
  // o3d-pnc8p: the parity hold being acknowledged as settled outside IMS, and the open fee repayment being acknowledged as applied (each with its own note).
  const [settlingOutsideParkId, setSettlingOutsideParkId] = useState<string | null>(null)
  const [settledOutsideReason, setSettledOutsideReason] = useState('')
  const [settledOutsideCreditNote, setSettledOutsideCreditNote] = useState('')
  const [settledOutsideNoCreditNote, setSettledOutsideNoCreditNote] = useState(false)
  // #1127 R1 M6: the held credit note being acknowledged as not a duplicate ("refundId:creditNoteId"), and why.
  const [notDuplicateKey, setNotDuplicateKey] = useState<string | null>(null)
  const [linkingBlockedRowId, setLinkingBlockedRowId] = useState<string | null>(null)
  const [linkSalesOrderId, setLinkSalesOrderId] = useState('')
  // The side-by-side check for the order being linked (set by "Check", cleared when the id changes or the dialog closes).
  const [linkPreview, setLinkPreview] = useState<Awaited<ReturnType<typeof previewHandMadeOrderLink>> | null>(null)
  const [notDuplicateReason, setNotDuplicateReason] = useState('')
  const [applyingFeeRefundId, setApplyingFeeRefundId] = useState<string | null>(null)
  const [feeAppliedNote, setFeeAppliedNote] = useState('')
  // o3d-w00 (Codex r1 #3): the park currently being hand-recorded, or null.
  const [recordingPark, setRecordingPark] = useState<RefundSyncParkRow | null>(null)
  // o3d-j625 r6 (review H4): the MANUAL-ONLY refusal being marked handled, and the operator's note.
  const [markingRefusal, setMarkingRefusal] = useState<{ id: string; label: string; input: HandPostInput } | null>(null)
  const [markingNote, setMarkingNote] = useState('')
  // Owner ruling Q5: the marked-handled refusal being unmarked (confirmation dialog).
  const [unmarkingRefusal, setUnmarkingRefusal] = useState<{ id: string; label: string } | null>(null)
  /**
   * o3d-j625 r16 (Codex round 15, HIGH 1): the two halves of settling a posting by hand that are NOT the
   * acknowledgement — taking it (which is what stops IMS queueing it) and giving it back.
   */
  const [claimingRefusal, setClaimingRefusal] = useState<{ id: string; label: string; input: HandPostInput } | null>(null)
  const [releasingRefusal, setReleasingRefusal] = useState<{ id: string; label: string; input: HandPostInput } | null>(null)
  /**
   * o3d-j625 r20 (Codex round 19, HIGH) — THE CLAIMS SECTION IS A WALK, NOT A CAP.
   *
   * r18's section drew the 500 oldest claims and stopped; round 19 showed that with 500 older claims and
   * enough older refusals a newer claim is in neither list, and its holder can leave. The rows are held here
   * so "Show more" can APPEND the next page and the lookup can REPLACE them, and they are seeded from the
   * server's first page so the initial render needs no round trip.
   *
   * `claimsBase` is the server page these came from: `router.refresh()` deliberately preserves useState, so
   * without it a release would re-render the section from stale local rows. Comparing the identity of the
   * server's array is what re-seeds the walk whenever the page reloads underneath it.
   */
  const [claimsBase, setClaimsBase] = useState(data.accountingHandPostClaims)
  const [claims, setClaims] = useState(data.accountingHandPostClaims)
  const [claimsCursor, setClaimsCursor] = useState(data.accountingHandPostClaimsNextCursor)
  const [claimsTotal, setClaimsTotal] = useState(data.summary.accountingHandPostClaims)
  const [claimsMatched, setClaimsMatched] = useState<number | null>(null)
  const [claimSearch, setClaimSearch] = useState('')
  /**
   * ══════════════════════════════════════════════════════════════════════════════════════════════════════
   * o3d-j625 r26 (owner decision, after Codex rounds 19/21/23/25) — THIS SECTION NO LONGER CLAIMS TO HAVE
   * SHOWN YOU EVERY ACTIVE CLAIM, AND THERE IS NO WEAKER VERSION OF THAT SENTENCE EITHER
   * ══════════════════════════════════════════════════════════════════════════════════════════════════════
   *
   * FOUR ROUNDS, EIGHT HIGHs, ONE PROPERTY. r19 found a cap hiding a claim; r20 answered with a walk. r21
   * found the walk's key was rewritable; r22 answered with the row's id and guarded the sentence with a
   * COUNT. r23 defeated the count with two cancelling changes; r24 answered with a strictly increasing
   * revision. r25 then found three more ways the assertion was wrong — an unsynchronised revision read on
   * page one, a filtered walk that skipped the check entirely, and a clear that orphaned a claim outright.
   * Every fix was correct, and every fix added the surface that produced the next finding.
   *
   * So the CLAIM is gone rather than defended again. "I have shown you every active claim" is not something
   * a non-snapshot walk over a set three concurrent human actions can change is able to say, and each
   * attempt to say it anyway cost a round. Nothing here prints it, nothing computes it, and the revision
   * table that existed only to support it is deleted along with its migration.
   *
   * WHAT REPLACES IT IS WHAT THE REQUIREMENT ACTUALLY WAS — a human must be able to FIND a stranded claim
   * and RELEASE it without knowing where it sits in a queue:
   *   · the longest-held block at the top, age-ordered, with the stale flag as a prompt;
   *   · the lookup by document / reference / posting type / refusal id;
   *   · Release on EVERY row, including another operator's;
   *   · "Show more", which is NAVIGATION over a stable order — it is not a proof and no longer pretends to be.
   */
  if (claimsBase !== data.accountingHandPostClaims) {
    setClaimsBase(data.accountingHandPostClaims)
    setClaims(data.accountingHandPostClaims)
    setClaimsCursor(data.accountingHandPostClaimsNextCursor)
    setClaimsTotal(data.summary.accountingHandPostClaims)
    setClaimsMatched(null)
    setClaimSearch('')
  }

  /** One page of claims, appended (walking) or replacing (a new lookup, or restarting the walk). */
  function loadClaims(options: { cursor: string | null; search: string; append: boolean }) {
    setError('')
    startTransition(async () => {
      const page = await listAccountingHandPostClaimsAction({ cursor: options.cursor, search: options.search })
      setClaims((current) => (options.append ? [...current, ...page.claims] : page.claims))
      setClaimsCursor(page.nextCursor)
      setClaimsTotal(page.total)
      setClaimsMatched(page.matched)
      setClaimLinks((current) => ({ ...current, ...page.recordLinks }))
    })
  }

  /** `key` is the row's; `record` is what the operator calls it. */
  function runAction(key: string, record: string, action: () => Promise<MaybeFreshAuthFailure>, successMessage: string) {
    void run(key, record, action, successMessage)
  }
  const status = (key: string) => <RowStatus state={rowState[key]} />
  // The claim pages read after the first bring their own names.
  const [claimLinks, setClaimLinks] = useState<RecordLinks>({})
  const links = { ...data.recordLinks, ...claimLinks }
  const name = (type: string, id: string) => recordName(links, type, id)
  const refusalLabel = (row: { type: string; referenceType: string; referenceId: string; refundRef: RefundRowRef | null }) =>
    `${row.type}${row.refundRef ? '' : ` ${name(row.referenceType, row.referenceId)}`}${refundRowLabelSuffix(row.refundRef)}`
  const heading = (id: ExceptionSectionId) => ({ title: exceptionSection(id).title, help: exceptionSection(id).help, helpTarget: sectionHelp(id), filtered })

  const empty = data.summary.total === 0
  // Bound once so the button can hand the action the hold THIS RENDER SAW, rather than the action
  // ending whatever hold happens to be recorded when the click lands (o3d-hl8l r6).
  const hold = data.maintenanceRecovery.hold

  return (
    <div className="space-y-4">
      {stepUpDialog}
      {claimingRefusal ? (
        <Dialog open onOpenChange={() => { if (!isPending) setClaimingRefusal(null) }}>
          <DialogContent showCloseButton={false} className="max-w-lg">
            <DialogHeader>
              <DialogTitle>Take {claimingRefusal.label} for hand posting</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">{claimWarningFor(claimingRefusal.input)}</p>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={isPending} onClick={() => setClaimingRefusal(null)}>Cancel</Button>
              <Button
                type="button"
                disabled={isPending}
                onClick={() => {
                  const target = claimingRefusal
                  runAction(
                    target.id,
                    target.label,
                    () => claimAccountingPostingRefusalForHandPostingAction(target.id),
                    TAKE_TOAST,
                  )
                  setClaimingRefusal(null)
                }}
              >
                <PencilLine className="h-3 w-3 mr-1" />Take for hand posting
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      {releasingRefusal ? (
        <Dialog open onOpenChange={() => { if (!isPending) setReleasingRefusal(null) }}>
          <DialogContent showCloseButton={false} className="max-w-lg">
            <DialogHeader>
              <DialogTitle>Release {releasingRefusal.label}</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">{releaseWarningFor(releasingRefusal.input)}</p>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={isPending} onClick={() => setReleasingRefusal(null)}>Cancel</Button>
              <Button
                type="button"
                variant="outline"
                disabled={isPending}
                onClick={() => {
                  const target = releasingRefusal
                  runAction(
                    target.id,
                    target.label,
                    () => releaseAccountingPostingRefusalHandPostClaimAction(target.id),
                    RELEASE_TOAST,
                  )
                  setReleasingRefusal(null)
                }}
              >
                <XCircle className="h-3 w-3 mr-1" />Release
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      {markingRefusal ? (
        <Dialog open onOpenChange={() => { if (!isPending) setMarkingRefusal(null) }}>
          <DialogContent showCloseButton={false} className="max-w-lg">
            <DialogHeader>
              <DialogTitle>Mark {markingRefusal.label} as handled</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">{markHandledWarningFor(markingRefusal.input)}</p>
            <div className="space-y-1">
              <Label htmlFor="refusal-handled-note">Note (optional) — e.g. the ledger journal number</Label>
              <Input
                id="refusal-handled-note"
                value={markingNote}
                maxLength={POSTING_REFUSAL_NOTE_MAX_LENGTH}
                onChange={(event) => setMarkingNote(event.target.value)}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={isPending} onClick={() => setMarkingRefusal(null)}>Cancel</Button>
              <Button
                type="button"
                disabled={isPending}
                onClick={() => {
                  const target = markingRefusal
                  runAction(
                    target.id,
                    target.label,
                    () => markAccountingPostingRefusalHandledAction(target.id, markingNote),
                    MARKED_TOAST,
                  )
                  setMarkingRefusal(null)
                  setMarkingNote('')
                }}
              >
                <CheckCircle2 className="h-3 w-3 mr-1" />Mark as handled
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      {unmarkingRefusal ? (
        <Dialog open onOpenChange={() => { if (!isPending) setUnmarkingRefusal(null) }}>
          <DialogContent showCloseButton={false} className="max-w-lg">
            <DialogHeader>
              <DialogTitle>Unmark {unmarkingRefusal.label}</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">{UNMARK_HANDLED_WARNING}</p>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={isPending} onClick={() => setUnmarkingRefusal(null)}>Cancel</Button>
              <Button
                type="button"
                disabled={isPending}
                onClick={() => {
                  const target = unmarkingRefusal
                  runAction(target.id, target.label, () => unmarkAccountingPostingRefusalHandledAction(target.id), UNMARKED_TOAST)
                  setUnmarkingRefusal(null)
                }}
              >
                <RotateCcw className="h-3 w-3 mr-1" />Unmark
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      {recordingPark ? (
        <RecordRefundManuallyDialog
          row={recordingPark}
          isPending={isPending}
          onClose={() => setRecordingPark(null)}
          onSubmit={(allocations, reason, confirmNotAlreadyCredited) => {
            const park = recordingPark
            runAction(
              `refund:${park.id}`,
              `WooCommerce refund ${park.externalRefundId}`,
              () => recordRefundParkManually(park.id, allocations, reason, { confirmNotAlreadyCredited }),
              'Refund recorded manually — the credit note was raised and the row is resolved.',
            )
            setRecordingPark(null)
          }}
        />
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-[1_1_18rem]">
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <Inbox className="h-5 w-5" />
            Sync Exceptions
          </h1>
          <p className="text-sm text-muted-foreground">
            Work that did not get through between IMS and the store, the warehouse or the accounts. Replay sends the original request again.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <HelpLink target={HELP_TOPICS.exceptionInbox} />
          <Link href="/sync" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
            <ArrowLeft className="h-4 w-4 mr-1" />Back to Integrations
          </Link>
        </div>
      </div>

      {error ? <p className="text-sm text-danger-ink" role="alert">{error}</p> : null}

      {empty ? (
        <Card className="p-8 text-center text-muted-foreground">
          <CheckCircle2 className="h-8 w-8 mx-auto mb-2 text-emerald-600" />
          No open sync exceptions — every queue is clean.
        </Card>
      ) : null}

      {(hold || data.maintenanceRecovery.recheckDueSince) && !hiddenSections.includes('maintenance') ? (
        <Card id="maintenance" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('maintenance')} count={data.summary.maintenanceRecovery}
            detail="While maintenance mode is on, inbound warehouse callbacks are refused with a 503 and NOTHING is written — the fence runs before the signature is verified, so a refused callback cannot leave a row. Recovery is by re-checking the ASNs afterwards, which is what these controls schedule and run."
            shown={data.summary.maintenanceRecovery}
            total={data.summary.maintenanceRecovery}
          />
          {hold ? (
            <div className="rounded-lg border border-amber-300 bg-amber-50/60 p-3 space-y-2">
              <p className="text-sm font-medium">
                Maintenance mode is HELD after a restore whose database backend could not be confirmed gone.
              </p>
              <p className="text-xs text-muted-foreground">
                Held {formatDateTime(hold.heldAt)} · backend pid{' '}
                <span className="font-mono">{hold.backendPid}</span>, started{' '}
                <span className="font-mono">{hold.backendStart}</span>
              </p>
              <p className="text-xs text-muted-foreground">{hold.reason}</p>
              <p className="text-xs text-muted-foreground">
                Ending the hold clears maintenance mode AND schedules a re-check of every open ASN, which is how the
                callbacks refused during the window are recovered. It refuses unless that backend is gone from
                pg_stat_activity at the moment you click — but the check only proves the backend has detached, not that
                the application is quiet. Take the application out of service first if it is not already.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={rowPending('maintenance-hold')}
                onClick={() => runAction(
                  'maintenance-hold',
                  'Maintenance hold',
                  // The hold THIS PAGE IS SHOWING, handed to the action so it can refuse if the row
                  // under the lock is a different restore's (o3d-hl8l r6). The action re-reads and
                  // compares; nothing here is trusted as a precondition.
                  () => endHeldMaintenanceWindow({
                    backendPid: hold.backendPid,
                    backendStart: hold.backendStart,
                    heldAt: hold.heldAt,
                  }),
                  'Ended the held maintenance window — a warehouse booked-in re-check is now due.',
                )}
              >
                <RotateCcw className="h-3 w-3 mr-1" />End the hold
              </Button>
              {status('maintenance-hold')}
            </div>
          ) : null}
          {data.maintenanceRecovery.recheckDueSince ? (
            <div className="rounded-lg border p-3 space-y-2">
              <p className="text-sm font-medium">
                A booked-in re-check is due for the maintenance window that ended{' '}
                {formatDateTime(data.maintenanceRecovery.recheckDueSince)}.
              </p>
              <p className="text-xs text-muted-foreground">
                The warehouse webhook sweeper drains this automatically about every five minutes. Run it here if that
                job is disabled or the scheduler is down. A re-check reconstructs the callback trigger and applies only
                what is still outstanding, so an ASN with nothing owed books nothing in.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={rowPending('maintenance-recheck')}
                onClick={() => runAction(
                  'maintenance-recheck',
                  'Warehouse re-check',
                  runPostMaintenanceRecheckNow,
                  'Re-checked the open ASNs for the closed maintenance window.',
                )}
              >
                <RotateCcw className="h-3 w-3 mr-1" />Run the re-check now
              </Button>
              {status('maintenance-recheck')}
            </div>
          ) : null}
        </Card>
      ) : null}

      {data.wmsPushDeadLetters.length > 0 ? (
        <Card id="wms-push-blocked" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('wms-push-blocked')} count={data.summary.wmsPushDeadLetters}
            detail="These orders never reached the warehouse (or a hold/cancel conflicted). They will not fulfil until replayed or resolved. A payload-invalid row cannot be replayed — fix the order data and the sweep re-queues it by itself."
            shown={data.wmsPushDeadLetters.length}
            total={data.summary.wmsPushDeadLetters}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[820px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>Connector</TableHead>
                <TableHead>Why</TableHead>
                <TableHead>Attempts</TableHead>
                <TableHead>Last error</TableHead>
                <TableHead>Last attempt</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.wmsPushDeadLetters.map((row) => (
                <TableRow key={row.orderId}>
                  <TableCell>
                    <Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.orderNumber ?? row.orderId}</Link>
                  </TableCell>
                  <TableCell className="text-xs">{row.connector}</TableCell>
                  {/* o3d-2k5r r5: derived on the server from the link's evidence. "Push failed" is
                      the one thing an AMBIGUOUS_CREATE row is not — nothing is known to have failed,
                      and the hazard is that the create SUCCEEDED and IMS never heard. */}
                  <TableCell className="text-xs">{row.why}</TableCell>
                  <TableCell className="text-xs">{row.attempts}</TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[320px] truncate" title={row.lastError ?? ''}>{row.lastError ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{row.lastAttemptAt ? formatDateTime(row.lastAttemptAt) : '—'}</TableCell>
                  <TableCell className="text-right">
                    {/* o3d-2k5r r5 — THE AFFORDANCE IS THE ACTION'S OWN ANSWER (`replayable`,
                        from `decideWmsPushReplay` on the server), never a state name read here.
                        This condition used to be `state === 'VALIDATION_FAILED'`, which meant every
                        other blocked state got a button — including an AMBIGUOUS_CREATE row on a
                        connector whose create cannot be repeated safely, which `replayWmsOrderPush`
                        refuses every single time and which the docs already promised had no button.
                        Where there is no button there is the
                        manual reconciliation instead, so the row still tells the operator what to
                        do. */}
                    {row.acknowledgeable ? (
                      <div className="space-y-1">
                        <span className="text-xs text-muted-foreground block text-left whitespace-normal">{row.replayRefusal}</span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={rowPending(`push:${row.orderId}`)}
                          onClick={() => runAction(`push:${row.orderId}`, `Order ${row.orderNumber ?? row.orderId}`, () => acknowledgeWmsAmendNotice(row.orderId), `Acknowledged the change notice for ${row.orderNumber ?? row.orderId}.`)}
                        >
                          Acknowledge
                        </Button>
                      </div>
                    ) : row.replayable ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={rowPending(`push:${row.orderId}`)}
                        onClick={() => runAction(`push:${row.orderId}`, `Order ${row.orderNumber ?? row.orderId}`, () => replayWmsOrderPush(row.orderId), `Re-queued the WMS push for ${row.orderNumber ?? row.orderId}.`)}
                      >
                        <RotateCcw className="h-3 w-3 mr-1" />Replay
                      </Button>
                    ) : (
                      <span className="text-xs text-muted-foreground block text-left whitespace-normal">{row.replayRefusal}</span>
                    )}
                    {status(`push:${row.orderId}`)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.outboxFailures.length > 0 ? (
        <Card id="outbox-failures" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('outbox-failures')} count={data.summary.outboxFailures}
            detail="Accounting posts, WooCommerce stock pushes, booked-in events and landed-cost journals that exhausted their retries. Replay resets the row with its original payload and restarts its retry ladder. A row with an unrecognised status was written by another version of IMS and needs an administrator."
            shown={data.outboxFailures.length}
            total={data.summary.outboxFailures}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[900px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Record and message</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Attempts</TableHead>
                <TableHead>Last error</TableHead>
                <TableHead>Updated</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.outboxFailures.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="text-xs">
                    {row.reference ? <div><RecordRefLink links={links} type={row.reference.type} id={row.reference.id} /></div> : null}
                    <div className="font-mono text-muted-foreground">{row.connector}/{row.operation}</div>
                  </TableCell>
                  <TableCell>
                    {row.unrecognisedStatus
                      ? <ToneBadge tone="danger" size="sm">{`Unrecognised: ${row.status}`}</ToneBadge>
                      : <StatusBadge domain="outbox" status="PERMANENT_FAILED" size="sm" />}
                  </TableCell>
                  <TableCell className="text-xs">{row.attempts}</TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[300px] truncate" title={row.lastError ?? ''}>{row.lastError ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(row.updatedAt)}</TableCell>
                  <TableCell className="text-right">
                    {row.unrecognisedStatus ? (
                      <span className="text-xs text-muted-foreground" title="Written by a version of IMS that is not running. Replay cannot work; deploy the version that recognises this status or escalate to whoever runs deployments.">Needs an administrator</span>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={rowPending(`outbox:${row.id}`)}
                        onClick={() => runAction(`outbox:${row.id}`, row.reference ? name(row.reference.type, row.reference.id) : `${row.connector}/${row.operation}`, () => replayOutboxException(row.id), 'Outbox row re-queued.')}
                      >
                        <RotateCcw className="h-3 w-3 mr-1" />Replay
                      </Button>
                    )}
                    {status(`outbox:${row.id}`)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.heldUnknownAsnEvents.length > 0 ? (
        <Card id="held-unknown-asn" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            alwaysShowDetail
            {...heading('held-unknown-asn')} count={data.summary.heldUnknownAsnEvents}
            detail="The warehouse booked in an ASN IMS does not know while ASN creation from IMS is held, so it was probably made by hand in the warehouse's system. Nothing is applied to IMS stock and the event waits (it is not dead-lettered). It clears itself if the ASN becomes known to IMS. Discard (Admin only) closes it for good without applying the receipt and writes nothing to the warehouse: do it once you have tied those goods out by hand, so it does not turn into a dead letter when ASN creation goes live."
            shown={data.heldUnknownAsnEvents.length}
            total={data.summary.heldUnknownAsnEvents}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[640px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Event</TableHead>
                <TableHead>ASN</TableHead>
                <TableHead>Received</TableHead>
                <TableHead>Next look</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.heldUnknownAsnEvents.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="text-xs font-mono">{row.externalEventId}</TableCell>
                  <TableCell className="text-xs">{row.externalAsnId ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(row.receivedAt)}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{row.nextRetryAt ? formatDateTime(row.nextRetryAt) : '—'}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={rowPending(`held:${row.id}`)}
                      onClick={() => runAction(`held:${row.id}`, `Delivery ${row.externalAsnId ?? row.externalEventId}`, () => discardHeldUnknownAsnEvent(row.id), 'Event discarded; its receipt was not applied.')}
                    >
                      <XCircle className="h-3 w-3 mr-1" />Discard
                    </Button>
                    {status(`held:${row.id}`)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.deadReceiptEvents.length > 0 ? (
        <Card id="inbound-events" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('inbound-events')} count={data.summary.deadReceiptEvents}
            detail="Booked-in and order/inventory webhooks, and store (WooCommerce) deliveries including order and refund deliveries held because the sending store could not be proven, that exhausted their retries. Their effect has NOT been applied; replay re-queues the original event for the webhook sweeper."
            shown={data.deadReceiptEvents.length}
            total={data.summary.deadReceiptEvents}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[820px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Event</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>About</TableHead>
                <TableHead>Attempts</TableHead>
                <TableHead>Last error</TableHead>
                <TableHead>Gave up</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.deadReceiptEvents.map((row) => (
                <TableRow key={`${row.kind}-${row.id}`}>
                  <TableCell className="text-xs font-mono">{row.connector} · {row.externalEventId}</TableCell>
                  <TableCell className="text-xs">{row.kind === 'booked-in' ? 'Delivery booked in' : row.kind === 'webhook' ? 'Warehouse update' : 'Store update'}</TableCell>
                  <TableCell className="text-xs">{row.reference ?? '—'}</TableCell>
                  <TableCell className="text-xs">{row.processingAttempts}</TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[300px] truncate" title={row.lastError ?? ''}>{row.lastError ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{row.deadLetteredAt ? formatDateTime(row.deadLetteredAt) : '—'}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={rowPending(`inbound:${row.kind}-${row.id}`)}
                      onClick={() => runAction(`inbound:${row.kind}-${row.id}`, `Event ${row.externalEventId}`, 
                        () => (row.kind === 'booked-in' ? replayDeadReceiptEvent(row.id) : row.kind === 'shopping-webhook' ? replayDeadShoppingWebhookEvent(row.id) : replayDeadWebhookEvent(row.id)),
                        'Event re-queued for the sweeper.',
                      )}
                    >
                      <RotateCcw className="h-3 w-3 mr-1" />Replay
                    </Button>
                    {status(`inbound:${row.kind}-${row.id}`)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.refundSyncParks.length > 0 ? (
        <Card id="refund-parks" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            alwaysShowDetail
            {...heading('refund-parks')} count={data.summary.refundSyncParks}
            detail={withLedgerCheck("Refunds that could not be applied. The refund/restock/credit-note has NOT posted, but the money HAS left WooCommerce. Retry re-fetches the order's refunds fresh from WooCommerce — use it for an amount mismatch fixed at the store. A QUARANTINED row was refused deliberately (its VAT could not be determined) and retry cannot clear it: record it manually against the order lines it covers.")}
            shown={data.refundSyncParks.length}
            total={data.summary.refundSyncParks}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[820px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>WC refund</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Error</TableHead>
                <TableHead>Parked</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.refundSyncParks.map((row) => (
                <Fragment key={row.id}>
                  <TableRow>
                    <TableCell>
                      {row.orderId
                        ? <Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.orderNumber ?? row.orderId}</Link>
                        : '—'}
                      {/* "id", not "#": this is the value the recovery panel asks for and the one the
                          REST path addresses, and it is not necessarily the order number WooCommerce
                          shows the customer. */}
                      {row.wcOrderId ? <span className="ml-2 text-xs text-muted-foreground font-mono">WC id {row.wcOrderId}</span> : null}
                    </TableCell>
                    <TableCell className="text-xs font-mono">{row.externalRefundId ?? '—'}</TableCell>
                    <TableCell><StatusBadge domain="shoppingSync" status={row.status} size="sm" /></TableCell>
                    <TableCell className="text-xs text-muted-foreground max-w-[320px] truncate" title={row.errorMessage ?? ''}>{row.errorMessage ?? '—'}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{formatDateTime(row.createdAt)}</TableCell>
                    <TableCell className="text-right space-x-1 whitespace-nowrap">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={rowPending(`refund:${row.id}`)}
                        onClick={() => runAction(`refund:${row.id}`, `Refund ${row.externalRefundId ?? ''} on order ${row.orderNumber ?? 'unknown'}`, async () => {
                          const result = await retryRefundSyncPark(row.id)
                          if ('success' in result && result.success && !result.synced) {
                            // o3d-w00: a QUARANTINED park is refused for a reason that is NOT an
                            // amount mismatch (undeterminable VAT basis, non-uniform tax), so naming
                            // one cause here would send the operator to the wrong remedy.
                            return { success: false, error: 'Retried, but the refund still did not apply — see the row\'s error.' }
                          }
                          return result
                        }, 'Refund re-synced and applied.')}
                      >
                        <RotateCcw className="h-3 w-3 mr-1" />Retry
                      </Button>
                      {/*
                        o3d-54p. Retry is the right first move and stays the default; this is the way
                        OUT of the park Retry can never resolve — one recorded against the WRONG
                        order, where every retry re-fetches an order that does not have this refund
                        and the true owner's refund create fails closed on the park forever.
                      */}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={rowPending(`refund:${row.id}`) || !row.orderId || !row.externalRefundId}
                        title="This park is on the wrong order — check WooCommerce and move or dismiss it"
                        onClick={() => setRecoveringParkId(recoveringParkId === row.id ? null : row.id)}
                      >
                        <Split className="h-3 w-3 mr-1" />Wrong order
                      </Button>
                      {/* zvec.19: this WooCommerce refund may be the payment of an IMS refund the shop still owed. IMS cannot tell (it writes no marker), so a person confirms. */}
                      {row.confirmableImsRefunds.map((candidate) => (
                        <Button
                          key={candidate.imsRefundId}
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={rowPending(`refund:${row.id}`)}
                          title="Links this WooCommerce refund to that IMS refund and resolves its task. No second credit note is raised. If it is a separate refund, record it as a separate refund from this row instead."
                          onClick={() => runAction(`refund:${row.id}`, `Refund ${row.externalRefundId ?? ''} on order ${row.orderNumber ?? 'unknown'}`, 
                            () => confirmParkedRefundSettlesImsRefund(row.id, candidate.imsRefundId),
                            'Linked: no second credit note was raised and the task is done.',
                          )}
                        >
                          <CheckCircle2 className="h-3 w-3 mr-1" />{`Confirm this WooCommerce refund settles IMS refund ${candidate.creditNoteNumber ?? candidate.imsRefundId}`}
                        </Button>
                      ))}
                      {/* o3d-pnc8p: the only route out of a refund-parity hold, whose manual credit note would be wrong. Creates nothing. */}
                      {row.settledOutsideAcknowledgeable ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={rowPending(`refund:${row.id}`)}
                          title={withLedgerCheck('For a refund that was settled, or needs nothing, outside IMS (its credit note settled in Xero). Closes this row and records who and why; nothing is created in IMS or sent to Xero, and the refund is not synced again.')}
                          onClick={() => { setSettledOutsideReason(''); setSettledOutsideCreditNote(''); setSettledOutsideNoCreditNote(false); setSettlingOutsideParkId(settlingOutsideParkId === row.id ? null : row.id) }}
                        >
                          <CheckCircle2 className="h-3 w-3 mr-1" />Settled outside IMS
                        </Button>
                      ) : null}
                      {/* o3d-w00 (Codex r1 #3): the only route out of a QUARANTINED park. */}
                      {row.manuallyRecordable ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={rowPending(`refund:${row.id}`)}
                          onClick={() => setRecordingPark(row)}
                        >
                          <PencilLine className="h-3 w-3 mr-1" />Record manually
                        </Button>
                      ) : null}
                      {status(`refund:${row.id}`)}
                    </TableCell>
                  </TableRow>
                  {settlingOutsideParkId === row.id ? (
                    <TableRow>
                      <TableCell colSpan={6} className="bg-muted/30 space-y-2">
                        <p className="text-xs text-muted-foreground">
                          Acknowledge that this refund was settled outside IMS ({row.orderCancelled ? <>its order is cancelled: the invoice was credited there already, or was never posted</> : <>its credit note settled in Xero with the accountant</>}). Nothing is created in IMS or sent to Xero, returned stock is not restocked, and the refund is not synced again. An open fee repayment on an earlier refund stays open until it is acknowledged as applied.
                        </p>
                        {row.noCreditNoteAllowed ? (
                          <label className="flex items-center gap-2 text-xs">
                            <input type="checkbox" checked={settledOutsideNoCreditNote} onChange={(event) => setSettledOutsideNoCreditNote(event.target.checked)} />
                            No credit note is needed ({row.vatOnlyHold ? 'the invoice is already ex-VAT in Xero, so there is nothing to reverse' : 'no invoice was posted, so there is nothing to credit'})
                          </label>
                        ) : null}
                        {!(row.noCreditNoteAllowed && settledOutsideNoCreditNote) ? (
                          <>
                            <Label htmlFor={`settled-outside-cn-${row.id}`} className="text-xs">The Xero credit note it was settled with (its number; IMS checks it exists in Xero and names this order or refund)</Label>
                            <Input id={`settled-outside-cn-${row.id}`} value={settledOutsideCreditNote} maxLength={50} onChange={(event) => setSettledOutsideCreditNote(event.target.value)} />
                          </>
                        ) : null}
                        <Label htmlFor={`settled-outside-${row.id}`} className="text-xs">How was it settled? (recorded with your name)</Label>
                        <Input id={`settled-outside-${row.id}`} value={settledOutsideReason} maxLength={500} onChange={(event) => setSettledOutsideReason(event.target.value)} />
                        <div className="space-x-2">
                          <Button
                            type="button"
                            size="sm"
                            disabled={rowPending(`refund:${row.id}`) || settledOutsideReason.trim() === '' || (settledOutsideCreditNote.trim() === '' && !(row.noCreditNoteAllowed && settledOutsideNoCreditNote))}
                            onClick={() => {
                              const reason = settledOutsideReason
                              const noCreditNote = row.noCreditNoteAllowed && settledOutsideNoCreditNote
                              const creditNote = noCreditNote ? null : settledOutsideCreditNote
                              setSettlingOutsideParkId(null)
                              runAction(`refund:${row.id}`, `Refund ${row.externalRefundId ?? ''} on order ${row.orderNumber ?? 'unknown'}`, () => acknowledgeRefundParkSettledOutsideIms(row.id, reason, creditNote, { noCreditNoteNeeded: noCreditNote }), 'Acknowledged as settled outside IMS. Nothing was created; the row is closed.')
                            }}
                          >
                            Acknowledge
                          </Button>
                          <Button type="button" size="sm" variant="ghost" disabled={rowPending(`refund:${row.id}`)} onClick={() => setSettlingOutsideParkId(null)}>Cancel</Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ) : null}
                  {recoveringParkId === row.id ? (
                    <TableRow>
                      <TableCell colSpan={6} className="bg-muted/30">
                        <RecoverRefundParkPanel
                          row={row}
                          busy={rowPending(`refund:${row.id}`)}
                          onCancel={() => setRecoveringParkId(null)}
                          onSubmit={(assertion) => {
                            setRecoveringParkId(null)
                            runAction(`refund:${row.id}`, `Refund ${row.externalRefundId ?? ''} on order ${row.orderNumber ?? 'unknown'}`, 
                              () => recoverRefundSyncPark(row.id, { observedOrderId: row.orderId as string, ...assertion }),
                              assertion.outcome === 'REASSIGN'
                                ? 'WooCommerce confirmed the refund on that order; the park moved there and is retryable from its new order.'
                                : 'WooCommerce did not list that refund on this order; the park is dismissed and no longer blocks it.',
                            )
                          }}
                        />
                      </TableCell>
                    </TableRow>
                  ) : null}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.openFeeRepayments.length > 0 ? (
        <Card id="open-fee-repayments" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            alwaysShowDetail
            {...heading('open-fee-repayments')} count={data.summary.openFeeRepayments}
            detail={withLedgerCheck('These credit notes WERE posted. Each credits a landed-cost fee that EAS left out of the refund amount, so the fee money is repaid separately. Apply that repayment to the credit note in Xero (do not post it again), then acknowledge it here. Acknowledging a later refund as settled outside IMS does not clear these.')}
            shown={data.openFeeRepayments.length}
            total={data.summary.openFeeRepayments}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[820px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>Fee repayment to apply</TableHead>
                <TableHead>Recorded</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.openFeeRepayments.map((row) => (
                <Fragment key={row.refundId}>
                  <TableRow>
                    <TableCell><Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.orderNumber ?? row.orderId}</Link></TableCell>
                    <TableCell className="text-xs">{row.instruction}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{formatDateTime(row.createdAt)}</TableCell>
                    <TableCell className="text-right">
                      <Button type="button" variant="outline" size="sm" disabled={rowPending(`fee:${row.refundId}`)} onClick={() => { setFeeAppliedNote(''); setApplyingFeeRefundId(applyingFeeRefundId === row.refundId ? null : row.refundId) }}>
                        <CheckCircle2 className="h-3 w-3 mr-1" />Repayment applied
                      </Button>
                      {status(`fee:${row.refundId}`)}
                    </TableCell>
                  </TableRow>
                  {applyingFeeRefundId === row.refundId ? (
                    <TableRow>
                      <TableCell colSpan={4} className="bg-muted/30 space-y-2">
                        <Label htmlFor={`fee-applied-${row.refundId}`} className="text-xs">{`What was applied? (for example "${row.gapForeign} repayment applied to ${row.creditNoteNumber ?? 'the credit note'} in Xero"; recorded with your name)`}</Label>
                        <Input id={`fee-applied-${row.refundId}`} value={feeAppliedNote} maxLength={500} onChange={(event) => setFeeAppliedNote(event.target.value)} />
                        <div className="space-x-2">
                          <Button
                            type="button"
                            size="sm"
                            disabled={rowPending(`fee:${row.refundId}`) || feeAppliedNote.trim() === ''}
                            onClick={() => {
                              const note = feeAppliedNote
                              setApplyingFeeRefundId(null)
                              runAction(`fee:${row.refundId}`, `Order ${row.orderNumber ?? row.orderId}`, () => acknowledgeFeeRepaymentApplied(row.refundId, note), 'Fee repayment acknowledged as applied.')
                            }}
                          >
                            Acknowledge
                          </Button>
                          <Button type="button" size="sm" variant="ghost" disabled={rowPending(`fee:${row.refundId}`)} onClick={() => setApplyingFeeRefundId(null)}>Cancel</Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ) : null}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.creditNoteDuplicateHolds.length > 0 ? (
        <Card id="credit-note-duplicate-holds" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            alwaysShowDetail
            {...heading('credit-note-duplicate-holds')} count={data.summary.creditNoteDuplicateHolds}
            detail={withLedgerCheck('Xero holds a credit note IMS did not raise (Xeroom-era, or raised by hand) that names the refund, or names only the order and credits exactly the same total. IMS creates or settles nothing for these refunds until it is decided which credit note stands. If a listed credit note belongs to another refund, record that here with a reason; IMS then retries this refund. If it is this refund\'s credit note, settle the refund\'s row on /sync as posted with it.')}
            shown={data.creditNoteDuplicateHolds.length}
            total={data.summary.creditNoteDuplicateHolds}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[820px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>Refund</TableHead>
                <TableHead>Credit note in Xero</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.creditNoteDuplicateHolds.flatMap((row) => row.candidates.map((cn) => {
                const key = `${row.refundId}:${cn.creditNoteId}`
                return (
                  <Fragment key={key}>
                    <TableRow>
                      <TableCell><Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.orderNumber ?? row.orderId}</Link></TableCell>
                      <TableCell className="text-xs font-mono">{row.externalRefundId ?? '—'}{row.creditNoteNumber ? ` (${row.creditNoteNumber})` : ''}</TableCell>
                      <TableCell className="text-xs">{`${cn.creditNoteNumber ?? cn.creditNoteId}, ${statusSpec('ledgerCreditNote', cn.status).label}${cn.total !== null ? `, ${cn.total.toFixed(2)}` : ''}${cn.date ? `, ${cn.date}` : ''}`}</TableCell>
                      <TableCell className="text-right">
                        <Button type="button" variant="outline" size="sm" disabled={rowPending(`cn:${row.refundId}:${cn.creditNoteId}`)} onClick={() => { setNotDuplicateReason(''); setNotDuplicateKey(notDuplicateKey === key ? null : key) }}>
                          <XCircle className="h-3 w-3 mr-1" />Not a duplicate
                        </Button>
                        <Button type="button" variant="outline" size="sm" className="ml-1" disabled={rowPending(`cn:${row.refundId}:${cn.creditNoteId}`)} onClick={() => { setNotDuplicateReason(''); setNotDuplicateKey(notDuplicateKey === `this:${key}` ? null : `this:${key}`) }}>
                          <CheckCircle2 className="h-3 w-3 mr-1" />{"It is this refund's"}
                        </Button>
                        {status(`cn:${row.refundId}:${cn.creditNoteId}`)}
                      </TableCell>
                    </TableRow>
                    {notDuplicateKey === `this:${key}` ? (
                      <TableRow>
                        <TableCell colSpan={4} className="bg-muted/30 space-y-2">
                          <p className="text-xs text-muted-foreground">{withLedgerCheck('Records that this credit note in Xero IS this refund\'s: a held create is settled as posted with it (IMS creates no second one); a held settlement is settled as not posted (IMS does not allocate or pay out its own on top). Which credit note stands is then the accountant\'s to put right in Xero.')}</p>
                          <Label htmlFor={`is-this-${key}`} className="text-xs">How was it established? (recorded with your name)</Label>
                          <Input id={`is-this-${key}`} value={notDuplicateReason} maxLength={500} onChange={(event) => setNotDuplicateReason(event.target.value)} />
                          <div className="space-x-2">
                            <Button type="button" size="sm" disabled={rowPending(`cn:${row.refundId}:${cn.creditNoteId}`) || notDuplicateReason.trim() === ''} onClick={() => { const reason = notDuplicateReason; setNotDuplicateKey(null); runAction(`cn:${row.refundId}:${cn.creditNoteId}`, `Order ${row.orderNumber ?? row.orderId}`, () => confirmCreditNoteIsThisRefunds(row.refundId, cn.creditNoteId, reason), 'Recorded: the credit note in Xero is this refund\'s.') }}>Confirm</Button>
                            <Button type="button" size="sm" variant="ghost" disabled={rowPending(`cn:${row.refundId}:${cn.creditNoteId}`)} onClick={() => setNotDuplicateKey(null)}>Cancel</Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ) : null}
                    {notDuplicateKey === key ? (
                      <TableRow>
                        <TableCell colSpan={4} className="bg-muted/30 space-y-2">
                          <Label htmlFor={`not-duplicate-${key}`} className="text-xs">Whose credit note is it? (recorded with your name)</Label>
                          <Input id={`not-duplicate-${key}`} value={notDuplicateReason} maxLength={500} onChange={(event) => setNotDuplicateReason(event.target.value)} />
                          <div className="space-x-2">
                            <Button
                              type="button"
                              size="sm"
                              disabled={rowPending(`cn:${row.refundId}:${cn.creditNoteId}`) || notDuplicateReason.trim() === ''}
                              onClick={() => {
                                const reason = notDuplicateReason
                                setNotDuplicateKey(null)
                                runAction(`cn:${row.refundId}:${cn.creditNoteId}`, `Order ${row.orderNumber ?? row.orderId}`, () => acknowledgeCreditNoteNotDuplicate(row.refundId, cn.creditNoteId, reason), 'Recorded as not a duplicate. The refund is retried as usual.')
                              }}
                            >
                              Acknowledge
                            </Button>
                            <Button type="button" size="sm" variant="ghost" disabled={rowPending(`cn:${row.refundId}:${cn.creditNoteId}`)} onClick={() => setNotDuplicateKey(null)}>Cancel</Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ) : null}
                  </Fragment>
                )
              }))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.stuckDispatches.length > 0 ? (
        <Card id="dispatch-dead-letters" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            alwaysShowDetail
            {...heading('dispatch-dead-letters')} count={data.summary.stuckDispatches}
            detail={
              'The WMS despatched these orders but IMS could not reconcile them (typically no IMS stock to consume). '
              + 'After repeated failures the sweep stops retrying; fix the order\u2019s stock position, then replay. '
              + 'Rows marked WITHDRAWAL STANDING are different: IMS refused to fulfil them because the customer asked to '
              + 'withdraw the order, so a replay would only refuse them again. If the warehouse had already despatched, '
              + 'record the despatch \u2014 IMS confirms it with the WMS first, then books the shipment, the stock and the '
              + 'despatch notification, and the request becomes a return.'
            }
            shown={data.stuckDispatches.length}
            total={data.summary.stuckDispatches}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[820px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>WMS order</TableHead>
                <TableHead>Why</TableHead>
                <TableHead>Attempts</TableHead>
                <TableHead>Error</TableHead>
                <TableHead>Held since</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.stuckDispatches.map((row) => (
                <TableRow key={row.orderId}>
                  <TableCell>
                    <Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.orderNumber ?? row.orderId}</Link>
                  </TableCell>
                  <TableCell className="text-xs font-mono">{row.externalOrderNumber ?? '—'}</TableCell>
                  <TableCell className="text-xs">
                    {row.withdrawalStanding ? (
                      <span
                        className="font-medium"
                        title="A withdrawal stands against this order, so IMS refused to mark it shipped, relieve stock or email the customer. Replaying re-runs the same check and holds it back again."
                      >
                        Withdrawal standing
                      </span>
                    ) : row.kind === 'unresolved' ? (
                      <span title="The WMS answered, but its record could not be read as a dispatch state. Quarantined so it stops holding the inbound sync back.">
                        Unreadable record
                      </span>
                    ) : (
                      <span title="Recording the despatch kept failing (the connection, or applying it to IMS).">Gave up after retries</span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">{row.failureCount}</TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[320px] truncate" title={row.reason ?? ''}>{row.reason ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{row.deadLetteredAt ? formatDateTime(row.deadLetteredAt) : '—'}</TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-2">
                      {/*
                        o3d-rbyg round 2: the remedy a withheld withdrawal actually needs. A CANCELLED
                        order (an APPROVED withdrawal) cannot carry a shipment in IMS at all, so it is
                        offered Dismiss instead — clearing the row without pretending the goods came back.
                      */}
                      {row.withdrawalStanding ? (
                        row.orderStatus === 'CANCELLED' ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={rowPending(`dispatch:${row.orderId}`)}
                            title="The order is cancelled, so IMS records no shipment for it. This clears the exception row; anything already despatched is handled as a return."
                            onClick={() => runAction(`dispatch:${row.orderId}`, `Order ${row.orderNumber ?? row.orderId}`, 
                              () => dismissWithdrawnDispatch(row.orderId),
                              'Cleared. The order stays cancelled — handle anything already despatched as a return.',
                            )}
                          >
                            <XCircle className="h-3 w-3 mr-1" />Dismiss
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={rowPending(`dispatch:${row.orderId}`)}
                            title="Confirms with the WMS that the goods have gone, releases the withdrawal hold, then books the shipment, the stock relief and the despatch notification."
                            onClick={() => runAction(`dispatch:${row.orderId}`, `Order ${row.orderNumber ?? row.orderId}`, 
                              () => recordWithdrawnDespatch(row.orderId),
                              'Despatch recorded — the shipment, the stock relief and the despatch notification were applied.',
                            )}
                          >
                            <PackageCheck className="h-3 w-3 mr-1" />Record despatch
                          </Button>
                        )
                      ) : null}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={rowPending(`dispatch:${row.orderId}`)}
                        title={row.withdrawalStanding
                          ? 'Only once the withdrawal itself is resolved — otherwise the sweep refuses this order again.'
                          : undefined}
                        onClick={() => runAction(`dispatch:${row.orderId}`, `Order ${row.orderNumber ?? row.orderId}`, () => replayStuckDispatch(row.orderId), 'Dispatch reconciliation re-queued for the next sweep.')}
                      >
                        <RotateCcw className="h-3 w-3 mr-1" />Replay
                      </Button>
                    </div>
                    {status(`dispatch:${row.orderId}`)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.systemicFailures.length > 0 ? (
        <Card id="connector-failures" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('connector-failures')} count={data.summary.systemicFailures}
            detail={
              'Most of what a sync pass tried failed at once, so the sweep read it as a CONNECTOR fault rather than '
              + 'broken orders: it parked nothing and every order stays eligible to recover by itself once the fault '
              + 'is fixed. Nothing here needs replaying. This row clears on the first pass that works. If it lasts '
              + 'more than a few passes the sweep gives up and isolates the exhausted orders one by one as usual; '
              + 'they then appear in the sections above.'
            }
            shown={data.systemicFailures.length}
            total={data.summary.systemicFailures}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[820px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Sweep</TableHead>
                <TableHead>Connector</TableHead>
                <TableHead>Since</TableHead>
                <TableHead>Failed in the last pass</TableHead>
                <TableHead>Passes</TableHead>
                <TableHead>State</TableHead>
                <TableHead>What the WMS said</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.systemicFailures.map((row) => (
                <TableRow key={`${row.connector}:${row.sweep}`}>
                  <TableCell className="text-xs font-medium">{row.label}</TableCell>
                  <TableCell className="text-xs">{row.connector}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(row.openedAt)}</TableCell>
                  <TableCell className="text-xs">
                    {row.failed} of {row.attempted}
                    {row.exhausted > 0 ? <span className="text-muted-foreground"> ({row.exhausted} out of retries)</span> : null}
                  </TableCell>
                  <TableCell className="text-xs">{row.consecutive}</TableCell>
                  <TableCell className="text-xs">{row.isolating ? 'Isolating one by one again' : 'Nothing parked'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[320px] truncate" title={row.reason ?? ''}>
                    {row.reason ?? '—'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.unresolvedDrift.length > 0 ? (
        <Card id="unreadable-records" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('unreadable-records')} count={data.summary.unresolvedDrift}
            detail={
              'The dispatch sweep could not read these orders from the WMS, and could not tell whether the '
              + 'ORDERS are broken or the CONNECTOR is: nothing else was readable to compare against. It will '
              + 'not isolate them on a guess — that would take the whole tenant out of sync for a fault one fix '
              + 'would clear — so inbound sync is held back until this is resolved. Fix the cause in the WMS '
              + 'then Retry; or, if these specific orders are genuinely broken, Isolate them so everything else '
              + 'resumes and each one appears above as a replayable row.'
            }
            shown={data.unresolvedDrift.length}
            total={data.summary.unresolvedDrift}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[820px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Connector</TableHead>
                <TableHead>Orders</TableHead>
                <TableHead>Unreadable since</TableHead>
                <TableHead>Passes</TableHead>
                <TableHead>What the WMS said</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.unresolvedDrift.map((row) => (
                <Fragment key={row.connector}>
                  <TableRow>
                    <TableCell className="text-xs font-medium">{row.connector}</TableCell>
                    <TableCell className="text-xs">
                      {row.linkCount}
                      {row.touched > 0 ? <span className="text-muted-foreground"> of {row.touched} checked</span> : null}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {row.firstSeenAt ? formatDateTime(row.firstSeenAt) : '—'}
                    </TableCell>
                    <TableCell className="text-xs">{row.consecutivePasses}</TableCell>
                    <TableCell className="text-xs text-muted-foreground max-w-[320px] truncate" title={row.reason ?? ''}>
                      {row.reason ?? '—'}
                    </TableCell>
                    <TableCell className="text-right space-x-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={rowPending(`drift:${row.connector}`)}
                        onClick={() => runAction(`drift:${row.connector}`, `Unreadable ${row.connector} records`, 
                          () => retryUnresolvedDriftCohort(row.connector, row.version),
                          'Cleared — the next sweep will re-check these orders.',
                        )}
                      >
                        <RotateCcw className="h-3 w-3 mr-1" />Retry
                      </Button>
                      {confirmingIsolate === row.eligibleVersion && row.eligibleCount > 0 ? (
                        <>
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            disabled={rowPending(`drift:${row.connector}`)}
                            onClick={() => {
                              setConfirmingIsolate(null)
                              runAction(`drift:${row.connector}`, `Unreadable ${row.connector} records`, 
                                () => isolateUnresolvedDriftCohort(row.connector, row.version, row.eligibleVersion),
                                'Isolated — inbound sync resumes, and each order is now replayable above.',
                              )
                            }}
                          >
                            Confirm — isolate {row.eligibleCount}
                          </Button>
                          <Button type="button" variant="ghost" size="sm" disabled={rowPending(`drift:${row.connector}`)} onClick={() => setConfirmingIsolate(null)}>
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={rowPending(`drift:${row.connector}`)}
                          onClick={() => setConfirmingIsolate(row.eligibleVersion)}
                          title={row.eligibleCount === 0 ? 'Nothing eligible to isolate' : undefined}
                        >
                          Isolate {row.eligibleCount}…
                        </Button>
                      )}
                      {status(`drift:${row.connector}`)}
                    </TableCell>
                  </TableRow>
                  {/*
                    o3d-51du: the orders Isolate would quarantine, on screen BEFORE
                    the click. Binding the action to a digest of the cohort only
                    guarantees the operator acts on the set the page showed them —
                    which means nothing while the page shows a bare count.
                  */}
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={6} className="pt-0 pb-3">
                      <div className="rounded-md border border-dashed bg-muted/20 p-2">
                        <p className="text-xs font-medium mb-1">
                          {confirmingIsolate === row.eligibleVersion
                            ? `These ${row.eligibleCount} order(s) will be quarantined:`
                            : `Orders Isolate would quarantine (${row.eligibleCount} of ${row.linkCount} in the cohort still eligible):`}
                        </p>
                        {row.eligibleCount > 0 ? (
                          <>
                            <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground max-h-48 overflow-y-auto">
                              {row.orders.map((order) => (
                                <li key={order.linkId} className="font-mono">
                                  {order.orderNumber ?? '(no number)'}
                                  {order.externalOrderNumber ? (
                                    <span className="text-muted-foreground/70"> → {order.externalOrderNumber}</span>
                                  ) : null}
                                </li>
                              ))}
                            </ul>

                            {row.eligibleCount > row.orders.length ? (
                              <p className="text-xs text-amber-600 mt-1">
                                Listing the first {row.orders.length} — Isolate quarantines all {row.eligibleCount}.
                              </p>
                            ) : null}
                          </>
                        ) : (
                          <p className="text-xs text-muted-foreground">
                            None of these orders is still eligible — they have resolved, shipped or been isolated
                            already. Isolate would do nothing.
                          </p>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                </Fragment>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.orderReconcileDrift.length > 0 ? (
        <Card id="reconcile-drift" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('reconcile-drift')} count={data.summary.orderReconcileDrift}
            detail="Findings from the latest scheduled IMS-vs-WMS order reconciliation. NOT_PUSHED: eligible order never reached the WMS (check the push cron). MISSING_IN_WMS: the WMS lost the order — re-push it. ACTIVE_AFTER_CANCEL: a cancelled order is still live in the WMS and may ship — cancel it there. CANCELLED_IN_WMS: the warehouse cancelled (or deleted, voided, rejected) an order IMS still treats as live, so it will never ship — IMS changed nothing; ask the warehouse, then cancel or refund the order in IMS."
            shown={data.orderReconcileDrift.length}
            total={data.summary.orderReconcileDrift}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[860px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>WMS order</TableHead>
                <TableHead>Category</TableHead>
                <TableHead>Detail</TableHead>
                <TableHead>Found</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.orderReconcileDrift.map((row, index) => (
                <TableRow key={`${row.orderId}-${row.category}-${index}`}>
                  <TableCell>
                    <Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.orderNumber ?? row.orderId}</Link>
                  </TableCell>
                  <TableCell className="text-xs font-mono">{row.externalOrderNumber ?? '—'}</TableCell>
                  <TableCell className="text-xs">{row.category.replaceAll('_', ' ').toLowerCase()}</TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[320px] truncate" title={row.detail ?? ''}>{row.detail ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{row.foundAt ? formatDateTime(row.foundAt) : '—'}</TableCell>
                  <TableCell className="text-right">
                    {/* o3d-2k5r r5: `repushable` is `decideWmsMissingRepush` — the same call the
                        action refuses on. A connector whose create does not refuse a duplicate gets
                        the reconciliation guidance rather than a button that cannot be pressed. */}
                    {row.repushable ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={rowPending(`reconcile:${row.orderId}:${row.category}`)}
                        onClick={() => runAction(`reconcile:${row.orderId}:${row.category}`, `Order ${row.orderNumber ?? row.orderId}`, () => repushMissingWmsOrder(row.orderId), 'Order re-queued for the next push sweep.')}
                      >
                        <RotateCcw className="h-3 w-3 mr-1" />Re-push
                      </Button>
                    ) : row.repushRefusal ? (
                      <span className="text-xs text-muted-foreground block text-left whitespace-normal">{row.repushRefusal}</span>
                    ) : null}
                    {status(`reconcile:${row.orderId}:${row.category}`)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.pennyMismatches.length > 0 ? (
        <Card id="total-mismatches" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('total-mismatches')} count={data.summary.pennyMismatches}
            detail={PUSH_TOTAL_MISMATCH_OPERATOR_NOTE}
            shown={data.pennyMismatches.length}
            total={data.summary.pennyMismatches}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[640px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>WMS order</TableHead>
                <TableHead>Drift</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.pennyMismatches.map((row) => (
                <TableRow key={row.orderId}>
                  <TableCell>
                    <Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.orderNumber ?? row.orderId}</Link>
                  </TableCell>
                  <TableCell className="text-xs font-mono">{row.externalOrderNumber ?? '—'}</TableCell>
                  <TableCell className="text-xs">{formatMismatchAmount(row.totalMismatchPence, row.currency, row.minorUnits)}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={rowPending(`penny:${row.orderId}`)}
                      onClick={() => runAction(`penny:${row.orderId}`, `Order ${row.orderNumber ?? row.orderId}`, () => clearPennyMismatchFlag(row.orderId), 'Mismatch flag cleared.')}
                    >
                      <CheckCircle2 className="h-3 w-3 mr-1" />Clear
                    </Button>
                    {status(`penny:${row.orderId}`)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.accountingFollowUpObligations.length > 0 ? (
        <Card id="follow-ups" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            alwaysShowDetail
            {...heading('follow-ups')} count={data.summary.accountingFollowUpObligations}
            /*
             * RENDERED FROM THE REGISTRY, NOT RESTATED (o3d-0bfh r9, Codex HIGH).
             *
             * This prop used to hold its own paragraph, and that paragraph still ended "create only
             * what is verifiably absent" three rounds after the registry remedy stopped saying it.
             * One rule with two authors: correcting the registry protected nobody, because THIS is
             * the sentence an operator reads. A payment can be PENDING in the local queue while
             * the ledger shows none — INVOICE_PAYMENT is enqueued before INVOICE_PDF, in separate
             * transactions — so an operator who creates on a clean read races the queued row, and a
             * second payment against an invoice is not undoable.
             *
             * There is now no second copy to go stale: the section text IS the registry's own
             * string, and each row's cell below carries that connector's own `operatorRemedy`, also
             * straight from the registry via `describeFollowUpObligationBacklogRow`. No operator
             * instruction is authored in this file at all, and
             * tests/accounting/follow-up-recovery-registry.test.ts scans this file to keep it that
             * way.
             */
            detail={FOLLOW_UP_OBLIGATION_OUTCOME_IS_UNKNOWN}
            shown={data.accountingFollowUpObligations.length}
            total={data.summary.accountingFollowUpObligations}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[860px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Connector</TableHead>
                <TableHead>Document</TableHead>
                <TableHead>Reference</TableHead>
                <TableHead>External id</TableHead>
                <TableHead>Owed since</TableHead>
                <TableHead>Why nothing re-drives it</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.accountingFollowUpObligations.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="text-xs">{row.connector}</TableCell>
                  <TableCell className="text-xs">{row.type} <StatusBadge domain="accountingSync" status={row.status} size="sm" /></TableCell>
                  <TableCell className="text-xs"><RecordRefLink links={links} type={row.referenceType} id={row.referenceId} /></TableCell>
                  <TableCell className="text-xs font-mono">{row.externalTransactionId ?? '—'}{row.standingLabel ? <span className="ml-1 text-warning-ink" data-testid="backlog-standing">({row.standingLabel})</span> : null}</TableCell>
                  <TableCell className="text-xs">{row.owedSince ? new Date(row.owedSince).toLocaleString() : '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{row.blockedBy} — {row.operatorRemedy}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {/*
        o3d-j625 r18 (Codex round 17, HIGH 2) — EVERY ACTIVE HAND-POST CLAIM, IN ITS OWN SECTION.

        BEFORE the refusal list, not after it: a claim is a posting IMS is actively declining to queue, and the
        section below is capped at the oldest 50 debts — which is exactly how a newer claim became unreachable.
        Its Release control acts on `refusalId`, so it works whether or not that refusal is rendered below.
      */}
      {(claims.length > 0 || claimsTotal > 0) && !hiddenSections.includes('hand-post-claims') ? (
        <Card id="hand-post-claims" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            alwaysShowDetail
            {...heading('hand-post-claims')} count={claimsTotal}
            detail={ACCOUNTING_POSTING_HAND_POST_CLAIM_DETAIL}
            shown={claims.length}
            total={claimsMatched ?? claimsTotal}
          />
          {/* o3d-j625 r22 (Codex round 21, HIGH): the LONGEST-HELD claims, age-ordered. The walk below is
              ordered by identity now — a key a re-take cannot rewrite — so its first page is no longer "the
              oldest claims", and this is what keeps a stranded claim surfacing without being hunted. It is a
              display aid and cannot hide anything: the complete walk is directly beneath it. */}
          {data.accountingHandPostClaimsLongestHeld.length > 0 ? (
            <div className="space-y-1">
              <p className="text-xs font-medium">{ACCOUNTING_POSTING_HAND_POST_CLAIM_LONGEST_HELD_DETAIL}</p>
              <ul className="text-xs text-muted-foreground space-y-1">
                {data.accountingHandPostClaimsLongestHeld.map((claim) => (
                  <li key={`longest-${claim.refusalId}`} className="flex items-center gap-2">
                    <span className={claim.stale ? 'text-warning-ink' : undefined}>
                      {claim.heldForHours < 1 ? 'under an hour' : `${claim.heldForHours} h`}
                    </span>
                    <RecordRefLink links={links} type={claim.referenceType} id={claim.referenceId} />
                    <RefundRefNames refundRef={claim.refundRef} />
                    <span>{claim.type}</span>
                    <span>— {claim.mine ? 'you' : (claim.byName ?? 'another operator')}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={rowPending(claim.refusalId)}
                      onClick={() => setReleasingRefusal({ id: claim.refusalId, label: refusalLabel(claim), input: NOT_LOADED_HAND_POST_INPUT })}
                    >
                      <XCircle className="h-3 w-3 mr-1" />Release
                    </Button>
                    {status(claim.refusalId)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {/* o3d-j625 r20: the LOOKUP. Reaching a claim must not depend on how many unrelated ones exist,
              and walking pages to find one document is reachable in principle and unusable in practice. */}
          <div className="space-y-1">
            <Label htmlFor="hand-post-claim-search">{ACCOUNTING_POSTING_HAND_POST_CLAIM_SEARCH_HINT}</Label>
            <div className="flex gap-2">
              <Input
                id="hand-post-claim-search"
                value={claimSearch}
                placeholder="Order or PO number, posting type, or refusal id"
                onChange={(event) => setClaimSearch(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') loadClaims({ cursor: null, search: claimSearch, append: false }) }}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isPending}
                onClick={() => loadClaims({ cursor: null, search: claimSearch, append: false })}
              >
                <Search className="h-3 w-3 mr-1" />Find
              </Button>
            </div>
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Posting</TableHead>
                <TableHead>Reference</TableHead>
                <TableHead>Held by</TableHead>
                <TableHead>Held for</TableHead>
                <TableHead>Postponed behind it</TableHead>
                <TableHead>Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {claims.map((claim) => (
                <TableRow key={claim.refusalId}>
                  <TableCell className="text-xs">{claim.type}</TableCell>
                  <TableCell className="text-xs"><RecordRefLink links={links} type={claim.referenceType} id={claim.referenceId} /><RefundRefNames refundRef={claim.refundRef} /></TableCell>
                  <TableCell className="text-xs">
                    {claim.mine ? 'You' : (claim.byName ?? 'another operator')}
                    <div className="text-muted-foreground">since {formatDateTime(claim.at)}</div>
                  </TableCell>
                  <TableCell className="text-xs">
                    {claim.heldForHours < 1 ? 'under an hour' : `${claim.heldForHours} h`}
                    {claim.stale ? (
                      <div className="text-warning-ink">{ACCOUNTING_POSTING_HAND_POST_CLAIM_STALE_NOTE}</div>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-xs">
                    {/* o3d-j625 r18 HIGH 1: postings IMS has already declined behind this claim. Shown HERE so
                        the holder learns before going to the ledger that the document has moved on. */}
                    {/* o3d-j625 r34: the UNACCOUNTED case first, because it is the one a plain count misreports.
                        With the stamp holding the debt, `deferredEdits` is 0 and 'none' would be a lie. */}
                    {claim.declineUnaccounted
                      ? 'at least one, NOT COUNTED — IMS declined a posting behind this claim and could not record '
                        + 'how many. Treat the ledger as possibly behind; this refusal will stay open.'
                      : claim.deferredEdits > 0
                        ? `${claim.deferredEdits} — the document has been saved again since; this refusal will stay open`
                        : 'none'}
                  </TableCell>
                  <TableCell className="text-xs">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={rowPending(claim.refusalId)}
                      onClick={() => setReleasingRefusal({ id: claim.refusalId, label: refusalLabel(claim), input: NOT_LOADED_HAND_POST_INPUT })}
                    >
                      <XCircle className="h-3 w-3 mr-1" />Release
                    </Button>
                    {status(claim.refusalId)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {/* o3d-j625 r20, narrowed by r26: the walk. Present EXACTLY when the server said a row beyond this
              page was read, so an operator can always get to the far end. It is NAVIGATION over a stable
              order and nothing more — when it is gone there is no sentence, because "you have now seen them
              all" is the claim four rounds of findings removed. */}
          {claimsCursor ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isPending}
              onClick={() => loadClaims({ cursor: claimsCursor, search: claimSearch, append: true })}
            >
              Show more claims
            </Button>
          ) : null}
        </Card>
      ) : null}

      {data.accountingPostingRefusals.length > 0 ? (
        <Card id="posting-refusals" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            alwaysShowDetail
            {...heading('posting-refusals')} count={data.summary.accountingPostingRefusals}
            /*
             * o3d-j625 r4/r5. Every sentence a refusal shows below is the REFUSING SITE's own — the reason,
             * what stands in IMS and the remedy are columns on the row, so this page cannot drift into a
             * second account of the same event. What is true of EVERY row in the section is the one exported
             * string below (review M-6: r4 wrote it as a literal here, which is the shape the sibling
             * section's guard bans, and for the same reason).
             */
            detail={ACCOUNTING_POSTING_REFUSAL_SECTION_DETAIL}
            shown={data.accountingPostingRefusals.length}
            total={data.summary.accountingPostingRefusals}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[860px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Document</TableHead>
                <TableHead>Reference</TableHead>
                <TableHead>Built for / active now</TableHead>
                <TableHead>Owed since</TableHead>
                <TableHead>What stands in IMS</TableHead>
                <TableHead>What to do</TableHead>
                <TableHead>How it clears</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.accountingPostingRefusals.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="text-xs">
                    {row.type} <span className="text-muted-foreground">({row.reason})</span>
                    {/* o3d-j625 r10: a provisional claim is not yet an established debt, and the row has to say so
                        where the operator reads it, not only in the remedy column. */}
                    {row.unconfirmed ? <div className="text-muted-foreground">Unconfirmed — not yet known to be owed</div> : null}
                  </TableCell>
                  <TableCell className="text-xs"><RecordRefLink links={links} type={row.referenceType} id={row.referenceId} /><RefundRefNames refundRef={row.refundRef} /></TableCell>
                  <TableCell className="text-xs">{row.chartConnector ?? 'none'} → {row.activeConnector ?? 'none'}</TableCell>
                  <TableCell className="text-xs">
                    {new Date(row.firstRefusedAt).toLocaleString()}
                    {row.refusedCount > 1 ? <span className="text-muted-foreground"> ({row.refusedCount} attempts)</span> : null}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">{row.committed}</TableCell>
                  <TableCell className="text-xs text-muted-foreground space-y-1">
                    {/* o3d-j625 r16: WHAT TO DO FIRST, above the refusing site's own remedy — which is now
                        rendered verbatim in every case (r14 used to rewrite it for a live row). The order is
                        what carries the safety argument; the site's sentence says what the refusal was. */}
                    {row.handPostOrder ? <div className="font-medium text-foreground">{row.handPostOrder}</div> : null}
                    <div>{row.remedy}</div>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground space-y-1">
                    {/* o3d-j625 r6 (review H4): the action exists ONLY on MANUAL-ONLY rows; the server refuses it on any other. */}
                    <div>{row.clearingNow ?? <>{row.clearing ? ACCOUNTING_POSTING_REFUSAL_CLEARING_LABEL[row.clearing] : ''}{row.clearingNote ?? 'Unclassified.'}</>}</div>
                    {/* o3d-j625 r36 (Codex round 35, HIGH 1) — THE INCOMPLETE HISTORY, BEFORE THE BUTTONS.
                        r34 stamped the row and taught the mark to say so, but the refusal TABLE rendered the flag
                        nowhere at all, so an operator met it only after acting. It goes ABOVE every action on this
                        row deliberately: Take, Mark and Release are all decisions that this changes, and a warning
                        underneath them is one the operator reads after choosing. `handPostDeferredEdits` is 0
                        whenever this is set, so no count on this row can carry the fact. */}
                    {row.handPostDeclineUnaccounted ? (
                      <div className="font-medium text-warning-ink">
                        {INCOMPLETE_HISTORY_BANNER}
                      </div>
                    ) : null}
                    {/* o3d-j625 r16: settling by hand is a two-step ACT. Until the posting is taken there is
                        no Mark-as-handled to press — the server refuses one without a claim, and offering a
                        button that always refuses is the "instruction that ends in a refusal" r14 banned. */}
                    {row.closable ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={rowPending(row.id)}
                        onClick={() => runAction(row.id, refusalLabel(row), 
                          () => closeRecordedRefundCreditNoteRefusalAction(row.id),
                          `Closed the row${refundRowLabelSuffix(row.refundRef)}.`,
                        )}
                      >
                        <CheckCircle2 className="h-3 w-3 mr-1" />Close this row
                      </Button>
                    ) : null}
                    {(row.clearing === 'manual' || row.clearing === 'retried' || row.clearing === 'cancelled') && row.handPostClaim === null && !row.closable && !row.alreadyPosted ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={rowPending(row.id)}
                        onClick={() => setClaimingRefusal({ id: row.id, label: refusalLabel(row), input: handPostInputOf(row) })}
                      >
                        <PencilLine className="h-3 w-3 mr-1" />Take for hand posting
                      </Button>
                    ) : null}
                    {row.previouslyMarked ? (
                      <div className="text-muted-foreground">
                        Previously marked handled{row.previouslyMarked.byName ? ` by ${row.previouslyMarked.byName}` : ''}{row.previouslyMarked.at ? ` on ${formatDateTime(row.previouslyMarked.at)}` : ''}{row.previouslyMarked.note ? ` (reference: ${row.previouslyMarked.note})` : ''}; unmarked {formatDateTime(row.previouslyMarked.unmarkedAt)}.
                      </div>
                    ) : null}
                    {row.handPostClaim && !row.handPostClaim.mine ? (
                      <div className="text-foreground">
                        Being settled by hand by {row.handPostClaim.byName ?? 'another operator'} since {formatDateTime(row.handPostClaim.at)}.
                      </div>
                    ) : null}
                    {row.handPostClaim?.mine && !row.alreadyPosted ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={rowPending(row.id)}
                        onClick={() => { setMarkingNote(''); setMarkingRefusal({ id: row.id, label: refusalLabel(row), input: handPostInputOf(row) }) }}
                      >
                        <CheckCircle2 className="h-3 w-3 mr-1" />Mark as handled
                      </Button>
                    ) : null}
                    {row.handPostClaim ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={rowPending(row.id)}
                        onClick={() => setReleasingRefusal({ id: row.id, label: refusalLabel(row), input: handPostInputOf(row) })}
                      >
                        <XCircle className="h-3 w-3 mr-1" />Release
                      </Button>
                    ) : null}
                    {status(row.id)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.accountingPostingRefusalsResolved.length > 0 ? (
        <Card id="resolved-refusals" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            alwaysShowDetail
            {...heading('resolved-refusals')}
            detail={ACCOUNTING_POSTING_REFUSAL_RESOLVED_DETAIL}
            shown={data.accountingPostingRefusalsResolved.length}
            total={data.accountingPostingRefusalsResolved.length}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[860px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Document</TableHead>
                <TableHead>Reference</TableHead>
                <TableHead>Resolved</TableHead>
                <TableHead>How</TableHead>
                <TableHead>Note</TableHead>
                <TableHead className="w-28" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.accountingPostingRefusalsResolved.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="text-xs">{row.type}</TableCell>
                  <TableCell className="text-xs"><RecordRefLink links={links} type={row.referenceType} id={row.referenceId} /><RefundRefNames refundRef={row.refundRef} /></TableCell>
                  <TableCell className="text-xs">{new Date(row.resolvedAt).toLocaleString()}</TableCell>
                  <TableCell className="text-xs">
                    {row.resolution === 'handled_manually'
                      ? `Marked handled${row.resolvedByName ? ` by ${row.resolvedByName}` : ''}`
                      : row.resolution === 'queued' ? 'Queued by IMS' : 'Resolved'}
                  </TableCell>
                  {/* Rendered as a text node, so React escapes it — the note is operator input. */}
                  <TableCell className="text-xs text-muted-foreground">{row.resolutionNote ?? '—'}</TableCell>
                  <TableCell className="text-right">
                    {row.resolution === 'handled_manually' ? (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={rowPending(row.id) || !row.unmarkable}
                          title={row.unmarkable ? undefined : (row.unmarkUnavailableReason ?? undefined)}
                          onClick={() => setUnmarkingRefusal({ id: row.id, label: refusalLabel(row) })}
                        >
                          <RotateCcw className="h-3 w-3 mr-1" />Unmark
                        </Button>
                        {row.unmarkable ? null : (
                          <p className="mt-1 text-xs text-muted-foreground text-left">{row.unmarkUnavailableReason}</p>
                        )}
                      </>
                    ) : null}
                    {status(row.id)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.productStructureConflicts.length > 0 ? (
        <Card id="product-conflicts" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('product-conflicts')} count={data.summary.productStructureConflicts}
            detail="The WooCommerce product sync refused to overwrite IMS-owned structure (bundle/BOM composition, a variable parent's children, a variant's parent), so the WooCommerce objects listed here exist nowhere in IMS — orders for those SKUs will import without a product or an allocation. Decide which side is right, then fix it in IMS or in WooCommerce; there is nothing to acknowledge, the next sync clears the row by itself. The product reconcile does not move past a conflicted product, so it retries automatically."
            shown={data.productStructureConflicts.length}
            total={data.summary.productStructureConflicts}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[860px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>IMS product</TableHead>
                <TableHead>IMS type</TableHead>
                <TableHead>WooCommerce id</TableHead>
                <TableHead>Conflict</TableHead>
                <TableHead>Found</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.productStructureConflicts.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>
                    {row.productId ? (
                      <Link className="underline underline-offset-2" href={`/inventory/${row.productId}`}>
                        {row.sku ?? row.productId}
                      </Link>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                    {row.productName ? <div className="text-xs text-muted-foreground">{row.productName}</div> : null}
                  </TableCell>
                  <TableCell className="text-xs">{row.productType ?? '—'}</TableCell>
                  <TableCell className="text-xs font-mono">{row.externalProductId ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[420px]" title={row.detail ?? ''}>{row.detail ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(row.foundAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.wcOrderEdits.length > 0 ? (
        <Card id="wc-order-edits" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('wc-order-edits')} count={data.summary.wcOrderEdits}
            detail="These orders were changed in WooCommerce (a line added, removed or swapped, a quantity or the total changed) after IMS imported them. IMS does not rewrite an imported order's lines or total, so it keeps allocating, sending to the warehouse and invoicing the ORIGINAL content. Compare the two orders and decide: amend the IMS order or the warehouse order by hand, or undo the edit in WooCommerce. There is nothing to acknowledge: the row clears itself when a later WooCommerce update shows the two orders agree again."
            shown={data.wcOrderEdits.length}
            total={data.summary.wcOrderEdits}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[860px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>What differs</TableHead>
                <TableHead>Found</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.wcOrderEdits.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>
                    {row.orderId ? (
                      <Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>
                        {row.externalOrderNumber ?? row.orderNumber ?? row.orderId}
                      </Link>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[560px]" title={row.detail ?? ''}>{row.detail ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(row.foundAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.wcHandLinkedStatusChanges.length > 0 ? (
        <Card id="hand-linked" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            alwaysShowDetail
            {...heading('hand-linked')} count={data.summary.wcHandLinkedStatusChanges}
            detail="WooCommerce reports a cancellation or a right-of-withdrawal request for the order you linked to a hand-made IMS order. IMS did not cancel or change your order, but it is HELD FROM THE WAREHOUSE (it is not sent) until this row is marked handled. Check with the customer and cancel the order here if it must not ship, then press Mark handled to release it. The row never clears by itself."
            shown={data.wcHandLinkedStatusChanges.length}
            total={data.summary.wcHandLinkedStatusChanges}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[860px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>What happened</TableHead>
                <TableHead>Found</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.wcHandLinkedStatusChanges.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>
                    {row.orderId ? (
                      <Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>
                        {row.orderNumber ?? row.externalOrderNumber ?? row.orderId}
                      </Link>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[560px]" title={row.detail ?? ''}>{row.detail ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(row.foundAt)}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={rowPending(`linked:${row.id}`)}
                      onClick={() => runAction(`linked:${row.id}`, `Order ${row.orderNumber ?? row.externalOrderNumber ?? row.id}`, () => dismissWcHandLinkedStatusChange(row.id), `Marked the WooCommerce status change on ${row.orderNumber ?? row.externalOrderNumber ?? row.id} as handled.`)}
                    >
                      Mark handled
                    </Button>
                    {status(`linked:${row.id}`)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.wcCompletionRefusals.length > 0 ? (
        <Card id="completion-refusals" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('completion-refusals')} count={data.summary.wcCompletionRefusals}
            detail="WooCommerce says these orders are completed, but IMS refused to turn that into shipments (for example the shipment lines do not cover what was ordered, net of refunds, or the IMS order has no lines at all). The store's notification was acknowledged and will not be sent again, so nothing brings the order back on its own. Open the order, put the shortfall right (or fulfil it in IMS), and the row clears by itself once the order is shipped, completed or cancelled. The exception is an order the store has REOPENED after it was completed: IMS keeps it fenced from the warehouse (the goods may already have left) and shows a Confirm button, which asks you to sign in again and records who confirmed that IMS may fulfil it."
            shown={data.wcCompletionRefusals.length}
            total={data.summary.wcCompletionRefusals}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[860px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>Why IMS refused</TableHead>
                <TableHead>Refused</TableHead>
                <TableHead>Since</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.wcCompletionRefusals.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>
                    <Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.orderNumber ?? row.externalOrderId}</Link>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[520px]" title={row.detail}>{row.detail || row.refusal}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{row.occurrences}x</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(row.raisedAt)}</TableCell>
                  <TableCell className="text-right">
                    {row.refusal === 'store_reopened_operator_decision' ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={rowPending(`completion:${row.orderId}`)}
                        onClick={() => {
                          if (!window.confirm(`Confirm that IMS may fulfil order ${row.orderNumber ?? row.orderId}? The store had reported it completed, so its goods may already have left. IMS re-reads the store first, and after you confirm the order can be allocated and sent from the warehouse. Only continue if you have checked that nothing has been despatched.`)) return
                          runAction(`completion:${row.orderId}`, `Order ${row.orderNumber ?? row.orderId}`, () => confirmReopenedOrderFulfillableByIms(row.orderId), `IMS may now fulfil ${row.orderNumber ?? row.orderId}.`)
                        }}
                      >
                        <CheckCircle2 className="h-3 w-3 mr-1" />Confirm IMS may fulfil
                      </Button>
                    ) : null}
                    {status(`completion:${row.orderId}`)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.doublePostageFlags.length > 0 ? (
        <Card id="double-postage" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            alwaysShowDetail
            {...heading('double-postage')} count={data.summary.doublePostageFlags}
            detail="The warehouse merged these orders into one parcel and more than one of the merged orders charged the customer postage. IMS never refunds automatically and the warehouse does not need to do anything. Check the orders, refund the extra postage by hand if it is due, then press Clear (it asks you to sign in again and records who cleared it)."
            shown={data.doublePostageFlags.length}
            total={data.summary.doublePostageFlags}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[860px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>Merged into</TableHead>
                <TableHead>What IMS found</TableHead>
                <TableHead>Flagged</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.doublePostageFlags.map((row) => (
                <TableRow key={row.orderId}>
                  <TableCell>
                    <Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.orderNumber ?? row.orderId}</Link>
                  </TableCell>
                  <TableCell className="text-xs font-mono">{row.externalOrderNumber ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[520px]" title={row.detail}>{row.detail}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(row.flaggedAt)}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={rowPending(`postage:${row.orderId}`)}
                      onClick={() => runAction(`postage:${row.orderId}`, `Order ${row.orderNumber ?? row.orderId}`, () => clearDoublePostageFlag(row.orderId), `Cleared the double-postage flag for ${row.orderNumber ?? row.orderId}.`)}
                    >
                      <CheckCircle2 className="h-3 w-3 mr-1" />Clear
                    </Button>
                    {status(`postage:${row.orderId}`)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      {data.blockedWcOrders.length > 0 ? (
        <Card id="blocked-imports" className="p-4 space-y-3 scroll-mt-4">
          <SectionHeading
            {...heading('blocked-imports')} count={data.summary.blockedWcOrders}
            detail="A safety check refused to import these WooCommerce orders (for example a line would be taxed at the order's default rate because its WooCommerce tax rate is not mapped, or a coupon does not reconcile with the order total). IMS does not import them in a degraded way, and it does not forget them: each order is re-checked by order id (up to 50 orders every 15 minutes) and imports itself as soon as the cause is fixed. Fix the cause (for a tax rate, map it on the Tax Rates tab); there is nothing to acknowledge here, the row clears when the order imports. Orders marked Needs manual import were refused by the exact store-credit check and will not import by themselves: check each in WooCommerce, create the sales order by hand, then press Link hand-made order and enter that sales order's id. Linking records the WooCommerce order on your order so it is never imported a second time, and clears this row. After linking, changes to that WooCommerce order are no longer imported: refunds and payments are recorded in IMS on the sales order. Do not leave a hand-made order unlinked."
            shown={data.blockedWcOrders.length}
            total={data.summary.blockedWcOrders}
          />
          <Table containerClassName="rounded-lg border" className="min-w-[860px]">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead>WooCommerce order</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead>What to fix</TableHead>
                <TableHead>Re-checks</TableHead>
                <TableHead>Blocked since</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.blockedWcOrders.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="text-xs font-mono">#{row.externalOrderNumber || row.externalOrderId}</TableCell>
                  <TableCell className="text-xs">
                    {row.reason === 'tax_rate_unmapped' ? 'Tax rate not mapped' : row.manualImport ? 'Needs manual import: coupon does not reconcile' : 'Coupon does not reconcile'}
                    {row.manualImport ? (
                      <span className="block text-muted-foreground">
                        Difference {row.manualImport.difference} {row.manualImport.currency} (allowed {row.manualImport.tolerance})
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[420px]" title={row.detail ?? ''}>{row.detail ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{row.attempts}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(row.blockedAt)}</TableCell>
                  <TableCell className="text-xs">
                    {row.manualImport ? (
                      linkingBlockedRowId === row.id ? (
                        <div className="space-y-2 min-w-[280px]">
                          <p className="text-muted-foreground">
                            After linking, changes to this WooCommerce order are <strong>no longer imported</strong>: the sales order is yours to manage in IMS. Record refunds and payments there by hand.
                          </p>
                          <Label htmlFor={`link-so-${row.id}`} className="text-xs">Id of the sales order you created by hand (from its page address, /sales/&lt;id&gt;)</Label>
                          <Input id={`link-so-${row.id}`} value={linkSalesOrderId} maxLength={64} onChange={(event) => { setLinkSalesOrderId(event.target.value); setLinkPreview(null) }} />
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={isPending || rowPending(`blocked:${row.id}`) || linkSalesOrderId.trim() === ''}
                            onClick={() => {
                              const salesOrderId = linkSalesOrderId
                              setError('')
                              startTransition(async () => {
                                const result = await withStepUp(() => previewHandMadeOrderLink(row.id, salesOrderId))
                                if (isFreshAuthFailure(result)) { setError('Fresh sign-in required.'); return }
                                setLinkPreview(result)
                              })
                            }}
                          >
                            Check
                          </Button>
                          {linkPreview && !linkPreview.success ? <p className="text-destructive">{linkPreview.error}</p> : null}
                          {linkPreview && linkPreview.success ? (
                            <div className="space-y-1">
                              <Table className="text-xs">
                                <TableHeader>
                                  <TableRow><TableHead /><TableHead>WooCommerce</TableHead><TableHead>Sales order</TableHead></TableRow>
                                </TableHeader>
                                <TableBody>
                                  <TableRow><TableCell>Order</TableCell><TableCell>#{linkPreview.wc.number}</TableCell><TableCell>{linkPreview.salesOrder.number}</TableCell></TableRow>
                                  <TableRow><TableCell>Currency</TableCell><TableCell>{linkPreview.wc.currency || '—'}</TableCell><TableCell>{linkPreview.salesOrder.currency}</TableCell></TableRow>
                                  <TableRow><TableCell>Total</TableCell><TableCell>{linkPreview.wc.total ?? '—'}</TableCell><TableCell>{linkPreview.salesOrder.total ?? '—'}</TableCell></TableRow>
                                  <TableRow><TableCell>Customer</TableCell><TableCell>{linkPreview.wc.customerName ?? '—'}<span className="block text-muted-foreground">{linkPreview.wc.customerEmail ?? ''}</span></TableCell><TableCell>{linkPreview.salesOrder.customerName ?? '—'}<span className="block text-muted-foreground">{linkPreview.salesOrder.customerEmail ?? ''}</span></TableCell></TableRow>
                                </TableBody>
                              </Table>
                              {linkPreview.problems.map((problem) => <p key={problem} className="text-destructive">{problem}</p>)}
                            </div>
                          ) : null}
                          <div className="space-x-2">
                            <Button
                              type="button"
                              size="sm"
                              disabled={rowPending(`blocked:${row.id}`) || !linkPreview || !linkPreview.success || linkPreview.problems.length > 0}
                              onClick={() => {
                                const salesOrderId = linkSalesOrderId
                                setLinkingBlockedRowId(null)
                                setLinkSalesOrderId('')
                                setLinkPreview(null)
                                runAction(`blocked:${row.id}`, `WooCommerce order #${row.externalOrderNumber || row.externalOrderId}`, () => linkHandMadeOrderToBlockedWcOrder(row.id, salesOrderId), `Linked the sales order to WooCommerce order #${row.externalOrderNumber || row.externalOrderId}. Changes to that WooCommerce order are no longer imported: refunds and payments are recorded in IMS on the sales order.`)
                              }}
                            >
                              Link
                            </Button>
                            <Button type="button" size="sm" variant="ghost" disabled={rowPending(`blocked:${row.id}`)} onClick={() => { setLinkingBlockedRowId(null); setLinkSalesOrderId(''); setLinkPreview(null) }}>Cancel</Button>
                          </div>
                        </div>
                      ) : (
                        <Button type="button" size="sm" variant="outline" disabled={rowPending(`blocked:${row.id}`)} onClick={() => { setLinkingBlockedRowId(row.id); setLinkSalesOrderId(''); setLinkPreview(null) }}>
                          Link hand-made order
                        </Button>
                      )
                    ) : null}
                    {status(`blocked:${row.id}`)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      <div role="status" aria-live="polite">
        {isPending ? <p className="text-xs text-muted-foreground flex items-center gap-1"><Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />Working…</p> : null}
      </div>
    </div>
  )
}

/** The credit note and order of a refund row, under its internal reference. */
function RefundRefNames({ refundRef }: { refundRef: RefundRowRef | null }) {
  if (!refundRef) return null
  return (
    <div className="font-sans text-muted-foreground">
      {refundRef.creditNoteNumber ? <div>Credit note {refundRef.creditNoteNumber}</div> : null}
      <div>
        Order <Link className="underline underline-offset-2" href={`/sales/${refundRef.orderId}`}>{refundRef.orderNumber ?? refundRef.orderId}</Link>
      </div>
    </div>
  )
}

function SectionHeading({ title, count, help, helpTarget, detail, shown, total, filtered, alwaysShowDetail }: {
  title: string
  count?: number
  /** Plain words: what this means and what to do. */
  help: string
  helpTarget: HelpTarget
  /** The fuller account, collapsed unless it carries a warning the operator must read before acting. */
  detail: string
  shown?: number
  total?: number
  filtered?: boolean
  alwaysShowDetail?: boolean
}) {
  const capped = shown != null && total != null && total > shown
  return (
    <div className="space-y-1">
      <HelpLink target={helpTarget} className="float-right ml-2" />
      <h2 className="text-sm font-semibold">{count == null ? title : `${title} (${count})`}</h2>
      <p className="text-sm">{help}</p>
      {capped ? (
        <p className="text-xs text-muted-foreground">
          {filtered ? `Showing ${shown} matching of ${total}.` : `Showing the ${shown} most recent of ${total}.`}
        </p>
      ) : null}
      {alwaysShowDetail ? <p className="text-xs text-muted-foreground">{detail}</p> : (
        <details className="text-xs text-muted-foreground">
          <summary className="inline-block min-h-6 cursor-pointer underline underline-offset-2">Details<span className="sr-only">: {title}</span></summary>
          <p className="mt-1">{detail}</p>
        </details>
      )}
    </div>
  )
}

/**
 * o3d-54p — the operator's end of the cross-order refund-park recovery.
 *
 * DELIBERATELY MINIMAL, and deliberately NOT a recommendation. It offers exactly the two things an
 * operator can be right about, and prescribes neither:
 *
 *   REASSIGN  "WooCommerce refund N belongs to WooCommerce order X, not this one."
 *   DISMISS   "WooCommerce no longer has this refund on this order at all."
 *
 * NEITHER IS BELIEVED ON ITS OWN. The server asks WooCommerce, fresh, before it writes anything, and
 * refuses with the specific contradiction when the answer disagrees — a reassign whose named order
 * does not have the refund, or a dismissal of a park WooCommerce still confirms. So the wording here
 * says what IMS will CHECK, not what it will assume, because an operator who thinks this button
 * moves a refund on their say-so will use it where they should have used Retry.
 *
 * The panel opens with no outcome selected and the confirm button disabled. There is no default,
 * because a default here is a recommendation about somebody else's money.
 */
function RecoverRefundParkPanel({
  row,
  busy,
  onCancel,
  onSubmit,
}: {
  row: RefundSyncParkRow
  busy: boolean
  onCancel: () => void
  onSubmit: (assertion: { outcome: 'REASSIGN'; wcOrderId: number } | { outcome: 'DISMISS'; reason?: string }) => void
}) {
  const [outcome, setOutcome] = useState<'REASSIGN' | 'DISMISS' | null>(null)
  const [wcOrderId, setWcOrderId] = useState('')
  const [reason, setReason] = useState('')

  const parsedWcOrderId = Number(wcOrderId.trim())
  const wcOrderIdValid = wcOrderId.trim() !== '' && Number.isSafeInteger(parsedWcOrderId) && parsedWcOrderId > 0
  const canSubmit = !busy && (outcome === 'DISMISS' || (outcome === 'REASSIGN' && wcOrderIdValid))

  return (
    <div className="space-y-3 py-2 text-xs">
      <p className="text-muted-foreground max-w-3xl">
        A WooCommerce refund belongs to exactly one order. While refund{' '}
        <span className="font-mono">{row.externalRefundId}</span> is parked here, its real order cannot have
        it applied — the refund, the credit note and the restock are all refused — and neither order can be
        deleted. Open the refund in WooCommerce and read its parent order off the refund itself before
        choosing.
      </p>
      <div className="flex flex-wrap gap-4">
        <label className="flex items-center gap-2">
          <input type="radio" name={`recover-${row.id}`} checked={outcome === 'REASSIGN'} onChange={() => setOutcome('REASSIGN')} />
          <span>It belongs to another WooCommerce order</span>
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" name={`recover-${row.id}`} checked={outcome === 'DISMISS'} onChange={() => setOutcome('DISMISS')} />
          <span>WooCommerce no longer has it on this order</span>
        </label>
      </div>

      {outcome === 'REASSIGN' ? (
        <div className="space-y-1 max-w-sm">
          {/*
            THE ID, NOT THE ORDER NUMBER. What is typed here is sent to WooCommerce verbatim as
            /orders/{value}/refunds, which addresses an order by its ID. On a plain store the two
            happen to be equal, so the wrong label costs nothing and reads as correct — but the
            moment a sequential-order-number plugin is in use they diverge, and then an operator who
            does what the label says supplies a number that addresses SOMEBODY ELSE'S order or no
            order at all. A refund reassigned onto the wrong order is the very fault this panel
            exists to repair. The nearest wrong answer is also the most visible one: the IMS order
            number in the row above this panel is not a WooCommerce id either.
          */}
          <label className="block text-muted-foreground" htmlFor={`wc-order-${row.id}`}>
            WooCommerce order ID that holds this refund
          </label>
          <Input
            id={`wc-order-${row.id}`}
            inputMode="numeric"
            value={wcOrderId}
            onChange={(event) => setWcOrderId(event.target.value)}
            placeholder={row.wcOrderId ? `not ${row.wcOrderId}` : 'e.g. 10432'}
          />
          <p className="text-muted-foreground">
            The ID, not the order number the customer sees — read it off the <span className="font-mono">id=</span>{' '}
            in the address bar while the order is open in WooCommerce, or off the refund&apos;s own{' '}
            <span className="font-mono">parent_id</span>. They are the same number on a plain store and
            different ones wherever order numbering is customised{row.wcOrderId ? <> — this park&apos;s own order is ID <span className="font-mono">{row.wcOrderId}</span></> : null}.
          </p>
          <p className="text-muted-foreground">
            IMS will ask WooCommerce which refunds that order actually has, right now, and refuse if this
            refund is not one of them. If it is, the park moves there as PENDING and becomes retryable from
            that order — the refund itself has still not been applied.
          </p>
        </div>
      ) : null}

      {outcome === 'DISMISS' ? (
        <div className="space-y-1 max-w-lg">
          <label className="block text-muted-foreground" htmlFor={`dismiss-reason-${row.id}`}>
            What you found (optional, recorded on the park)
          </label>
          <Input
            id={`dismiss-reason-${row.id}`}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="e.g. refund deleted in WooCommerce on 12 Aug"
          />
          <p className="text-muted-foreground">
            IMS will ask WooCommerce which refunds THIS order actually has, right now, and refuse if this
            refund is still one of them. Dismissing only removes a park WooCommerce contradicts — it does
            not apply the refund anywhere, so if the money did leave the business, reassign it instead
            wherever its real order is known.
          </p>
          {row.wcOrderId ? null : (
            <p className="text-destructive">
              This order has no WooCommerce link, so there is no order for IMS to ask about and a dismissal
              cannot be verified. Reassign it to the order that really holds the refund instead.
            </p>
          )}
        </div>
      ) : null}

      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          disabled={!canSubmit}
          onClick={() => {
            if (outcome === 'REASSIGN' && wcOrderIdValid) onSubmit({ outcome: 'REASSIGN', wcOrderId: parsedWcOrderId })
            else if (outcome === 'DISMISS') onSubmit(reason.trim() ? { outcome: 'DISMISS', reason: reason.trim() } : { outcome: 'DISMISS' })
          }}
        >
          Check WooCommerce and recover
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  )
}

/**
 * o3d-w00 (Codex r1 #3): the completion path for a QUARANTINED refund park.
 *
 * The refund was refused because IMS could not work out how to record it — an undeterminable gross→net
 * basis, or an order that is not uniformly taxed. Retry re-runs that same decision, so it can never
 * clear. What IMS is missing is the one thing only a person knows: which parts of the order the refunded
 * money covered. Entering that here raises the credit note against them (each carrying its own VAT
 * identity) and resolves the row.
 *
 * Amounts are GROSS (tax-inclusive) — Codex r2 #2. The credit note has to SETTLE the storefront refund,
 * so the split must add up to the figure WooCommerce returned, and gross is the only figure the operator
 * has: net entry would mean hand-dividing by each line's rate until the total happened to land. The
 * server converts each amount at the rate that target will be re-grossed at, and refuses the recording
 * if the total does not match the parked refund.
 *
 * Codex r2 #3: SHIPPING is one of the targets. Without it a refund that included postage could not be
 * described here at all.
 */
function RecordRefundManuallyDialog({
  row,
  isPending,
  onSubmit,
  onClose,
}: {
  row: RefundSyncParkRow
  isPending: boolean
  onSubmit: (allocations: RefundParkAllocationInput[], reason: string, confirmNotAlreadyCredited: boolean) => void
  onClose: () => void
}) {
  const [reason, setReason] = useState('')
  const [notCredited, setNotCredited] = useState(false)
  const [amounts, setAmounts] = useState<Record<string, string>>({})
  const targetKey = (target: RefundParkAllocationTarget) => target.lineId ?? 'shipping'
  const allocated = Object.values(amounts).reduce((sum, value) => sum + (Number(value) || 0), 0)
  const parkedGross = row.refundGrossForeign == null ? null : Number(row.refundGrossForeign)
  const reconciled = parkedGross != null && Number.isFinite(parkedGross) && Math.abs(allocated - parkedGross) <= 0.005
  const outstanding = parkedGross == null ? 0 : parkedGross - allocated

  return (
    <Dialog open onOpenChange={() => { if (!isPending) onClose() }}>
      <DialogContent showCloseButton={false} className="max-w-2xl sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Record WooCommerce refund {row.externalRefundId} manually</DialogTitle>
        </DialogHeader>
        {parkedGross == null ? (
          // The reconciliation has nothing to check against, so recording is closed — but not a dead
          // end: Retry re-reads the refund from WooCommerce and re-parks it with the payload, and
          // restores the quarantine if that fetch fails.
          <div className="space-y-3">
            <p className="text-sm">
              This park does not carry the WooCommerce refund it came from, so an amount recorded here could not be
              checked against the refund it settles.
            </p>
            <p className="text-sm text-muted-foreground">
              Use <strong>Retry</strong> on this row first — that re-reads the refund from WooCommerce and stores it —
              then record it manually. Retry cannot double-credit: the refund is still quarantined, so nothing posts.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground">
              This refund could not be converted automatically, so no credit note exists — but the money has already
              been returned to the customer in WooCommerce. Split it across the parts of the order it actually covered.
              Enter <strong>GROSS (tax-inclusive)</strong> amounts; each is converted to net at the VAT rate its credit
              will be posted at, and the split must add up to the refund exactly.
            </p>
            {row.orderCancelled ? (
              <div className="rounded-md border border-amber-300 bg-amber-50/60 p-3 space-y-2">
                <p className="text-xs">
                  This order is cancelled. Recording the refund raises a credit note against its posted invoice, and IMS cannot see whether the
                  invoice has already been credited in the accounting system. No stock is booked: the goods never left.
                </p>
                <label className="flex items-center gap-2 text-xs">
                  <input type="checkbox" checked={notCredited} onChange={(event) => setNotCredited(event.target.checked)} />
                  I have checked: the invoice has not already been credited
                </label>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="record-refund-reason">Reason / reference *</Label>
              <Input
                id="record-refund-reason"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder="e.g. WC refund 7101 — 2 units returned at 20%, plus the postage"
                className="h-9 text-sm"
              />
            </div>
            <Table containerClassName="rounded-md border" className="min-w-[560px]">
              <TableHeader className="bg-muted/40">
                <TableRow>
                  <TableHead>Order line</TableHead>
                  <TableHead>VAT</TableHead>
                  <TableHead className="text-right">Left to refund (gross)</TableHead>
                  <TableHead className="text-right w-32">Refund gross</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {row.allocationTargets.map((target) => (
                  <TableRow key={targetKey(target)}>
                    <TableCell className="text-xs">
                      {target.kind === 'shipping'
                        ? <span className="font-medium">{target.description}</span>
                        : <>{target.sku ? `${target.sku} — ` : ''}{target.description}</>}
                      {/* o3d-w00 (Codex r3 #1): a target whose posted VAT identity can't be established
                          can't be allocated to — the credit note would come to a different figure than
                          the refund it settles. Say so here, with the fix, rather than let the operator
                          type an amount the server will refuse. */}
                      {target.unrecordableReason ? (
                        <span className="mt-1 block text-xs text-warning-ink">{target.unrecordableReason}</span>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {target.taxRateName ?? 'none'} ({(Number(target.vatRate) * 100).toFixed(0)}%)
                    </TableCell>
                    <TableCell className="text-right text-xs font-mono">{target.remainingGrossForeign}</TableCell>
                    <TableCell>
                      <Input
                        type="number"
                        min={0}
                        step="0.01"
                        disabled={Boolean(target.unrecordableReason)}
                        value={amounts[targetKey(target)] ?? ''}
                        onChange={(event) => setAmounts((previous) => ({ ...previous, [targetKey(target)]: event.target.value }))}
                        className="h-7 text-sm text-right w-28 ml-auto font-mono"
                      />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <div className="flex justify-end text-sm">
              <div className="space-y-0.5 text-right">
                <div>
                  WooCommerce refunded: <span className="ml-2 font-mono font-medium">{row.refundGrossForeign} {row.currency ?? ''}</span>
                </div>
                <div className={reconciled ? 'text-success-ink' : 'text-warning-ink'}>
                  Allocated (gross): <span className="ml-2 font-mono font-medium">{allocated.toFixed(2)}</span>
                  {reconciled ? ' — matches' : ` — ${outstanding > 0 ? `${outstanding.toFixed(2)} still to allocate` : `${Math.abs(outstanding).toFixed(2)} over`}`}
                </div>
              </div>
            </div>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>
            {parkedGross == null ? 'Close' : 'Cancel'}
          </Button>
          {parkedGross == null ? null : (
            <Button
              type="button"
              // The server re-checks all of this; disabling here just stops a submission that cannot succeed.
              disabled={(row.orderCancelled && !notCredited) || isPending || !reconciled || !reason.trim()}
              onClick={() => onSubmit(
                row.allocationTargets
                  .map((target) => ({
                    lineId: target.lineId,
                    lineKind: target.kind,
                    grossAmountForeign: Number(amounts[targetKey(target)]) || 0,
                  }))
                  .filter((allocation) => allocation.grossAmountForeign > 0),
                reason, notCredited)}
            >
              {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Record refund
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
