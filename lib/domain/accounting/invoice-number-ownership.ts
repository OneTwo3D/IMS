import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
/**
 * WHO OWNS THE NUMBER WE ARE ABOUT TO POST UNDER (o3d-k26m.5).
 *
 * The sales-invoice create is `POST /Invoices`, which is UPDATE-OR-CREATE on InvoiceNumber: hand
 * it a number the organisation already holds and it does not create a second document and does
 * not error — it REPLACES the one that is there and returns its InvoiceID. That verb was licensed
 * on a premise that no longer holds. It was safe while the number was MINTED BY US and unique by
 * construction; o3d-k26m.1 changed the source to WooCommerce's own `_wcpdf_invoice_number`, which
 * is correct (it is the number on the customer's PDF) and which the outgoing xeroom plugin is
 * ALSO posting to the same live organisation today, for the same orders, under the same numbers.
 *
 * So the failure mode inverted. Before, a cutover double-post produced two visibly duplicated
 * documents. Now it produces ONE document, silently overwritten — xeroom's invoice replaced by
 * ours, with no error anywhere, no second row to reconcile, and nothing in the audit trail except
 * a modification. Parity of numbering was supposed to make a double-post DETECTABLE; combined
 * with an upserting verb it makes it invisible.
 *
 * DOCUMENTATION IS NOT A FENCE. This module is the refusal. Before a create, the ledger is asked
 * who holds the number, and the post proceeds only when the answer is "nobody" or "a document IMS
 * already owns". Everything else is refused — including, deliberately, the case where the ledger
 * cannot be asked at all, and the case where the answer cannot be shown to be COMPLETE.
 *
 * WHY REFUSING IS THE RIGHT DIRECTION. A refused post leaves the order un-invoiced: the number
 * still exists, the WooCommerce PDF still exists, the sync row carries the reason, and an operator
 * can post it the moment the ownership question is settled. An overwritten live invoice has no
 * equivalent: the replaced document's lines, contact, dates and (if it was paid) its payment
 * allocation are gone, and nothing in either system knows they were ever different.
 *
 * WHY A LOOKUP AND NOT A CUTOVER MARKER. The alternative considered was a per-order handover
 * marker — a local flag asserting "xeroom is no longer responsible for this order, so IMS may
 * post it". That is an assertion ABOUT the ledger rather than a question PUT TO it, and every way
 * it can be wrong ends in the same silent overwrite: a marker set for an order xeroom had already
 * invoiced, a backfill or manual re-send from the plugin after the marker was set, a number reused
 * across the two systems' sequences. It also has to be maintained by hand for 14,415 historical
 * orders and every order in flight during cutover. The lookup needs no maintenance, is right by
 * construction for orders nobody thought about, and its wrong answers are refusals rather than
 * overwrites. The marker's one advantage — no extra API call — is not worth paying for in
 * irreversible writes.
 *
 * ------------------------------------------------------------------------------------------------
 * WHAT THE FENCE IS FOR ONCE XEROOM IS GONE, AND WHAT THE PRE-POST RECORD PROVES (Codex round 3)
 * ------------------------------------------------------------------------------------------------
 * Xeroom is REMOVED at cutover, not run alongside IMS. There are three states and only one writer
 * in each of them:
 *
 *   1. today      — xeroom posts; IMS sales invoices are OFF by owner instruction;
 *   2. cutover    — xeroom removed, IMS enabled;
 *   3. afterwards — IMS is the only writer, and Xero still holds ~14,415 documents xeroom posted,
 *                   under exactly the numbers IMS now derives from `_wcpdf_invoice_number`.
 *
 * SO THE FENCE IS ABOUT THE STANDING SET, NOT A CONCURRENT WRITER. Those 14,415 documents do not
 * disappear when the plugin does, and after cutover there is no second system left to notice an
 * overwrite. The realistic route to one is a re-import, a backfill, or a re-queue of an order
 * xeroom invoiced months ago: each arrives as an ordinary create under the number the customer's
 * PDF already carries, and each is caught here — PROVIDED THE LOOKUP CANNOT MISS. That is now the
 * load-bearing property of the whole fence, and it lives in
 * lib/connectors/xero/invoice-number-claim.ts.
 *
 * WHAT THE PRE-POST RECORD PROVES. `attemptedInvoiceNumber` records, before the request leaves,
 * that this row was about to post under this number at a moment when the ledger's answer permitted
 * it. Round 2 turned that into a licence to post — "nobody held it then, somebody holds it now,
 * therefore the holder is ours". The RECORD is kept; the INFERENCE is retired, and not only
 * because a foreign writer could take the number in between:
 *
 *   - it is a fact about the LOOKUP's moment. It cannot identify who holds the number now;
 *   - it is consulted ONLY when the lookup says the number IS held. After cutover the only way a
 *     historical xeroom document can be held-now and unclaimed-then is THAT THE LOOKUP MISSED IT.
 *     So the licence would fire precisely in the state where the fence has already failed: it
 *     turns one overwrite into a repeated one, and removes the refusal that would have exposed it.
 *     A licence whose soundness depends on the lookup being exhaustive must not also be the
 *     compensation for a lookup that is not;
 *   - and the window it was meant to cover is not a foreign-system race any more. With xeroom gone
 *     the only things that can take a number between the lookup and the post are ANOTHER IMS
 *     WORKER — local, bounded (each sync row is claimed by exactly one worker, so this needs two
 *     rows carrying the same number) — or a person typing an invoice into Xero by hand. Neither is
 *     a reason to reintroduce the inference.
 *
 * The record therefore survives as MESSAGE MATERIAL and as a durability gate before an
 * irreversible write, and licenses nothing.
 *
 * AND THE WORKER RACE IS NOW CLOSED RATHER THAN MERELY DESCRIBED (Codex round 4). It is the one
 * race that survives the cutover, and it is local, so it is fenced where it happens: the same
 * `attemptedInvoiceNumber` record is written BEFORE every post that lands on the number and doubles
 * as an EXCLUSIVE IN-FLIGHT CLAIM on it, so two workers cannot both find themselves unopposed. The
 * mechanism and its proof are in `takeInvoiceNumberPostSlot` in
 * lib/connectors/xero/sync-processor.ts; it only ever REFUSES, so it still licenses nothing. That
 * is also why this decision no longer carries a `recordAttempt` flag: the record is not a
 * conclusion of the ownership rule, it is what the connector must do before any post at all, and a
 * flag that was true in both post branches would only have disguised that.
 *
 * THE PRICE, STATED. The create carries an Idempotency-Key derived from the queue entry
 * (`buildXeroIdempotencyKey`), and Xero replays the original response for a repeated key inside
 * its retention window — which is what used to make a crash-after-post self-heal. The fence
 * refuses BEFORE that request is made, so it forfeits the heal: a lost response settles as
 * NUMBER_HELD_BY_FOREIGN_DOCUMENT until an operator confirms the document is ours and links it to
 * the order, after which the ordinary retry UPDATES it. That is a recoverable outcome bought with
 * an unrecoverable one. Making it automatic again would need evidence FROM THE LEDGER that the
 * holder is ours — the holder's own `UpdatedDateUTC` against `attemptedInvoiceNumberAt` is the
 * cheap candidate — and it is deliberately not built: it is machinery for a rare recovery path,
 * and its wrong answer is an overwrite while the refusal's is a phone call (o3d-k26m.8).
 */

/**
 * THE NUMBER AS THE LEDGER SEES IT — ONE DEFINITION, USED BY EVERY PART OF THE FENCE (round 5).
 *
 * Two strings that reduce to the same identity are THE SAME INVOICE to Xero. `POST /Invoices` is
 * update-or-create on the number, and the matching is case-insensitive — which the lookup already
 * knew, because it re-compares its own response case-insensitively before believing a row is a
 * claim on the number it asked about (lib/connectors/xero/invoice-number-claim.ts).
 *
 * SO ANY PART OF THE FENCE THAT USES A NARROWER IDENTITY HAS A HOLE IN IT. Round 4's post-slot
 * mutex compared `attemptedInvoiceNumber` as an exact string: two sync rows carrying `INV-1` and
 * `inv-1` — which is one document in the ledger and one upsert target — took two INDEPENDENT
 * slots, so each worker found itself unopposed and the second post silently replaced the first.
 * That is precisely the outcome the mutex exists to prevent, reached by agreeing with Xero about
 * which document is at stake while disagreeing with it about which numbers name that document.
 *
 * `trim()` because the trimmed number is the question the ledger was actually asked (the lookup
 * trims before building the filter), and an answer is only evidence about the question it answered.
 *
 * `toLowerCase()` and NOT `toLocaleLowerCase()`, deliberately: a locale-sensitive fold makes the
 * identity depend on the HOST that computed it, and two workers deciding whether they hold the same
 * number must never be able to disagree because of where they run.
 *
 * IT IS NOT WHAT GETS POSTED. The number on the wire stays verbatim — it is the number on the
 * customer's own PDF (o3d-k26m.1) — and the local record of an attempt stays verbatim too. This is
 * only how the fence decides that two of them are ONE.
 */
export function xeroInvoiceNumberIdentity(invoiceNumber: string): string {
  return invoiceNumber.trim().toLowerCase()
}

/** One ledger document, as much of it as the ownership question needs. */
export type LedgerInvoiceClaim = {
  /** The external document id — Xero's InvoiceID. */
  invoiceId: string
  /** The number as the ledger holds it. */
  invoiceNumber: string
  /** Xero invoice Status: DRAFT / SUBMITTED / AUTHORISED / PAID / VOIDED / DELETED. */
  status: string
  /** Whose invoice it is, when the ledger says. Message material only — never part of the rule. */
  contactName?: string
  /** The document total, when the ledger says. Message material only in the ownership rule. */
  total?: number
  /** The ledger's Reference text, its currency and its date, when it says. Read by the invoice-document fetch to tie the document to ONE order; the ownership rule never reads them. */
  reference?: string
  currencyCode?: string
  dateString?: string
  /** The ledger's last-modified stamp for the document. */
  updatedDateUtc?: string
  /** The ledger's document Type (ACCREC, ACCPAY) when it stated one. The ownership fence treats a missing Type as a claim; the invoice-document fetch REQUIRES an explicit ACCREC. */
  type?: string
}

/**
 * The answer to "who holds this number?".
 *
 * `ok: false` is NOT "nobody holds it". The two are opposite answers and conflating them is the
 * whole defect: an unreachable ledger would license exactly the post the fence exists to stop.
 *
 * `claims` IS AN EXHAUSTIVE SET, and the lookup owes that guarantee. An empty array does not mean
 * "no holder was seen", it means "the ledger was asked, the WHOLE result set was read, and nobody
 * holds it" — because an empty array is what authorises the post that overwrites. A lookup that
 * cannot prove it read the whole set must return `ok: false` instead (see
 * lib/connectors/xero/invoice-number-claim.ts, where a full page is a failure and not an answer).
 */
export type InvoiceNumberLookup =
  | {
      ok: true
      claims: LedgerInvoiceClaim[]
      /**
       * WHICH LEDGER SAID SO (o3d-k26m.5 r7, finding 2).
       *
       * An answer is evidence about the organisation that gave it and about no other. Which
       * organisation that is is resolved per call, so a reconnect, a tenant re-pin or a refresh
       * landing elsewhere between this read and the write it authorises makes the answer be about
       * a different ledger from the one that gets written to — and "nobody holds this number" in
       * org A is not a fact about org B, where nobody was asked anything at all.
       *
       * REQUIRED, not optional. A lookup that cannot say which organisation answered cannot have
       * its answer bound to a write, and an unbindable permission is not one: the lookup fails
       * closed instead of returning claims nobody can attribute.
       */
      tenantId: string
      /** The connection generation of the same request (null when the stored connection predates it). Lets a later read of the same document be bound to this connection. */
      connectionGeneration?: string | null
    }
  | {
      ok: false
      error: string
      /**
       * The question could not be ASKED, as opposed to not answered — the number carries a
       * character the ledger's filter reads as syntax (see the comma case in
       * lib/connectors/xero/invoice-number-claim.ts). Nothing about waiting or reconnecting changes
       * that, so the refusal it produces is permanent and names a different remedy.
       */
      unaskable?: boolean
      /** The HTTP status of the refusal, when the ledger gave one: 429 and the like tell a sweep to stop. */
      httpStatus?: number
    }

export type InvoiceNumberRefusalCode =
  /** The payload has no invoice number at all. */
  | 'NO_INVOICE_NUMBER'
  /** The ledger could not be asked, or could not be shown to have answered in full. Retryable. */
  | 'LEDGER_LOOKUP_UNAVAILABLE'
  /** The number itself cannot be expressed in the ledger's filter, so the question is unaskable. */
  | 'NUMBER_NOT_ASKABLE'
  /** Held by a document IMS has never recorded. The cutover case: almost certainly xeroom's. */
  | 'NUMBER_HELD_BY_FOREIGN_DOCUMENT'
  /** Held by a document IMS owns — but for a DIFFERENT order than the one being posted. */
  | 'NUMBER_HELD_BY_ANOTHER_IMS_DOCUMENT'
  /** Held by a voided/deleted document. Xero will not accept a modification of one. */
  | 'NUMBER_HELD_BY_VOIDED_DOCUMENT'
  /** Held by more than one live document, so which one an upsert would replace is unknowable. */
  | 'NUMBER_HELD_BY_MULTIPLE_DOCUMENTS'

export type InvoiceNumberPostDecision =
  | {
      post: true
      /**
       * - `unclaimed`   — the ledger holds no document with this number, and said so in full.
       * - `own-document`— the number is held by the very document this order is linked to; the
       *                   POST modifies our own invoice, which is what an update is.
       */
      basis: 'unclaimed' | 'own-document'
      /** The document the post will land on, when one already exists. */
      claimedInvoiceId?: string
      /**
       * THE ORGANISATION THIS PERMISSION IS ABOUT (o3d-k26m.5 r7, finding 2).
       *
       * Carried out of the lookup and onto the decision so that a permission cannot be held
       * without also holding the ledger it was granted in. The caller must re-state it at the
       * instant of the write, against the tenant the outgoing request actually carries: a verdict
       * reached against one organisation licenses nothing in another, and the create is
       * update-or-create on the number in whichever organisation receives it.
       *
       * It is on the `post: true` branch alone, deliberately — a refusal needs no ledger to be
       * bound to, and putting it on both would invite the same unbound comparison one level up.
       */
      answeredByTenantId: string
    }
  | {
      post: false
      code: InvoiceNumberRefusalCode
      /**
       * Whether trying again unchanged could ever succeed. `true` only for a lookup that failed:
       * an ownership refusal is a verdict about the ledger's contents and repeating it just
       * spends API budget on the same answer.
       */
      retryable: boolean
      /** Operator-facing. Says which number, who holds it, and what to do. */
      reason: string
    }

/** Statuses in which a Xero invoice holds its number but cannot be modified. */
const UNMODIFIABLE_STATUSES = new Set(['VOIDED', 'DELETED'])

function describeClaim(claim: LedgerInvoiceClaim): string {
  const parts = [`invoice ${claim.invoiceId}`, `status ${claim.status}`]
  if (claim.contactName) parts.push(`contact "${claim.contactName}"`)
  if (typeof claim.total === 'number' && Number.isFinite(claim.total)) parts.push(`total ${claim.total}`)
  return parts.join(', ')
}

/** " 2 voided/deleted documents also hold that number (…)." — context, never part of the rule. */
function describeAlsoHeldBy(dead: LedgerInvoiceClaim[]): string {
  if (dead.length === 0) return ''
  const phrase = dead.length === 1 ? 'document also holds' : 'documents also hold'
  return ` ${dead.length} voided/deleted ${phrase} that number (${dead.map(describeClaim).join('; ')}).`
}

/**
 * The refusal of a parallel-phase DRAFT. EVERY refusal reachable for a draft is worded here and nowhere else, so none of them can borrow the real-invoice remedies ("post it by hand and
 * link the document to the order", "void ... and re-queue"): in draft mode those would create a second REAL invoice beside Xeroom's, or lead to a re-queue that meets the same refusal.
 * The tail is the same for all of them: the draft is optional, nothing is owed, and the row may simply be cancelled.
 */
const DRAFT_REFUSAL_TAIL =
  'It is a parallel-phase comparison draft only (the other system\'s invoice is the real one): do NOT link any document to the order and do NOT create any invoice for it manually. '
  + 'Nothing is owed: cancel this sync row if the draft is not wanted.'

function draftRefusal(code: InvoiceNumberRefusalCode, retryable: boolean, lead: string): InvoiceNumberPostDecision {
  return { post: false, code, retryable, reason: withLedgerCheck(`${lead} ${DRAFT_REFUSAL_TAIL}`) }
}

function decideDraftNumberPost(params: {
  invoiceNumber: string | undefined
  lookup: InvoiceNumberLookup
  attemptedInvoiceNumber?: string | null
  orderLabel: string
  draftOwnership?: { ownDocumentIds?: readonly string[]; ownAttemptedNumbers?: readonly string[]; reference?: string | null }
}): InvoiceNumberPostDecision {
  const invoiceNumber = params.invoiceNumber
  const label = params.orderLabel
  if (!invoiceNumber) return draftRefusal('NO_INVOICE_NUMBER', false, `Refusing to send the comparison draft for ${label} with no invoice number.`)
  if (!params.lookup.ok && params.lookup.unaskable) {
    return draftRefusal(
      'NUMBER_NOT_ASKABLE',
      false,
      `Refusing to send the comparison draft ${invoiceNumber} for ${label}: the ledger cannot be asked who holds that number (${params.lookup.error}). NOTHING WAS SENT. `
      + 'The number is the WooCommerce invoice number taken verbatim, so only renumbering the invoice in WooCommerce makes a draft possible for this order.',
    )
  }
  if (!params.lookup.ok) {
    return draftRefusal('LEDGER_LOOKUP_UNAVAILABLE', true, `Could not ask the ledger who holds ${invoiceNumber} before sending the comparison draft for ${label}: ${params.lookup.error}. NOTHING WAS SENT; this retries on its own once the accounting connection is reachable again.`)
  }
  const answeredByTenantId = params.lookup.tenantId
  const claims = params.lookup.claims
  if (claims.length === 0) return { post: true, basis: 'unclaimed', answeredByTenantId }
  const live = claims.filter((claim) => !UNMODIFIABLE_STATUSES.has(claim.status.toUpperCase()))
  const dead = claims.filter((claim) => UNMODIFIABLE_STATUSES.has(claim.status.toUpperCase()))
  if (live.length > 1) {
    return draftRefusal('NUMBER_HELD_BY_MULTIPLE_DOCUMENTS', false, `Refusing to send the comparison draft ${invoiceNumber} for ${label}: ${live.length} live documents hold that number (${live.map(describeClaim).join('; ')}), so which one an update would replace cannot be established.${describeAlsoHeldBy(dead)}`)
  }
  if (live.length === 0) {
    return draftRefusal('NUMBER_HELD_BY_VOIDED_DOCUMENT', false, `Refusing to send the comparison draft ${invoiceNumber} for ${label}: that number is held by a ${dead[0].status} document (${describeClaim(dead[0])}), which the ledger will not modify and which keeps the number for ever.${describeAlsoHeldBy(dead.slice(1))}`)
  }
  const holder = live[0]
  const ownIds = params.draftOwnership?.ownDocumentIds ?? []
  const byRecordedId = ownIds.includes(holder.invoiceId)
  const orderReference = params.draftOwnership?.reference?.trim() || null
  // the number this row, or a cancelled / retired / earlier draft row of the same order, set out to post under (a worker that died mid-post leaves a draft with no recorded id)
  const attemptedHere = (params.attemptedInvoiceNumber?.trim() || null) === invoiceNumber || (params.draftOwnership?.ownAttemptedNumbers ?? []).includes(invoiceNumber)
  const byLostResponse = attemptedHere && orderReference !== null && (holder.reference?.trim() || null) === orderReference
  if (holder.status.toUpperCase() === 'DRAFT' && (byRecordedId || byLostResponse)) {
    return { post: true, basis: 'own-document', claimedInvoiceId: holder.invoiceId, answeredByTenantId }
  }
  return draftRefusal(
    'NUMBER_HELD_BY_FOREIGN_DOCUMENT',
    false,
    `Refusing to send the comparison draft ${invoiceNumber} for ${label}: the ledger already holds that number on a document that cannot be shown to be this order's own draft (${describeClaim(holder)}). `
    + 'Only a DRAFT that a draft row of this order recorded, or that this row set out to create and that carries this order\'s reference, is updated in place.',
  )
}

/**
 * Decide whether a sales-invoice CREATE may be sent.
 *
 * `ownedInvoiceId` is the external id the local order already carries (SalesOrder
 * .accountingInvoiceId) — the authoritative, and now the ONLY, "this ledger document is ours"
 * record. It is written from the response of the post that created it, so it is evidence produced
 * by the ledger itself rather than an inference about it.
 */
export function decideInvoiceNumberPost(params: {
  /** The number the payload will post under. */
  invoiceNumber: string | null | undefined
  /** What the ledger said when asked who holds it. */
  lookup: InvoiceNumberLookup
  /** SalesOrder.accountingInvoiceId — the document IMS already owns for this order, if any. */
  ownedInvoiceId?: string | null
  /**
   * The number a PREVIOUS attempt on this same queue entry set out to post under.
   *
   * MESSAGE MATERIAL ONLY — never part of the rule, exactly like `contactName` on a claim. It
   * proves that this row was about to post under this number at a moment when the ledger said
   * nobody held it; it does NOT prove that whoever holds it now is us (see the header). Its only
   * job is to turn "some unknown document holds your number" into "this row already tried to post
   * under this number, so check whether the holder is ours before assuming it is xeroom's".
   */
  attemptedInvoiceNumber?: string | null
  /** How to name the local order in the refusal (order number, or id). */
  orderLabel: string
  /**
   * The document is an IMS parallel-phase DRAFT (its number is the IMS- prefix on the Woo number). A draft is never the order's invoice, so an order is never linked to it:
   * a DRAFT holder of this number that this very row already set out to post under is the draft itself (a lost response) and is adopted (updated in place); any other holder is
   * refused with wording that never suggests linking it to the order or posting anything by hand.
   */
  draft?: boolean
  /**
   * PROOF THAT A DRAFT HOLDER IS OURS (draft rows only). `attemptedInvoiceNumber` is message material and proves nothing about who holds the number now, so a DRAFT holder is adopted
   * (updated in place) only on one of two pieces of evidence that tie the document to THIS ORDER:
   *   - `ownDocumentIds`: the ledger ids that draft rows of this same order recorded when their post succeeded (a retired or earlier draft row's document: the route for a second
   *     draft row of the order, which would otherwise be refused for ever);
   *   - or the row's own earlier attempt under this number (`attemptedInvoiceNumber`) AND the holder's Reference equal to this order's reference (`reference`): the lost-response case,
   *     where the document was created but its id never recorded. `ownAttemptedNumbers` extends "this row's own earlier attempt" to the attempts of this order's other draft rows
   *     (a cancelled or retired row whose post may have landed: a retry spent, a stale PROCESSING claim, or the number stamp on a row not retired as never sent; a row that never reached the stamp counts for nothing), so a stray draft they left can be adopted by the order's next draft row; the Reference match is still required.
   * A DRAFT someone made manually, or another order's draft, carries neither and is refused.
   */
  draftOwnership?: { ownDocumentIds?: readonly string[]; ownAttemptedNumbers?: readonly string[]; reference?: string | null }
}): InvoiceNumberPostDecision {
  const invoiceNumber = params.invoiceNumber?.trim()
  if (params.draft) return decideDraftNumberPost({ ...params, invoiceNumber })
  if (!invoiceNumber) {
    return {
      post: false,
      code: 'NO_INVOICE_NUMBER',
      retryable: false,
      reason:
        `Refusing to post a sales invoice for ${params.orderLabel} with no invoice number. The create is `
        + 'update-or-create on the invoice number, so an empty one cannot be fenced against the documents '
        + 'already in the ledger.',
    }
  }

  if (!params.lookup.ok && params.lookup.unaskable) {
    // NOT retryable, and that distinction is the whole reason this code exists: an unreachable
    // ledger comes back, a number the filter cannot express does not. Telling an operator to wait
    // for the connection would be telling them to wait for something that has already happened.
    return {
      post: false,
      code: 'NUMBER_NOT_ASKABLE',
      retryable: false,
      reason:
        withLedgerCheck(`Refusing to post ${params.orderLabel} as invoice number ${invoiceNumber}: the ledger cannot be asked who `
        + `holds that number — ${params.lookup.error}. NOTHING WAS SENT. The create is update-or-create on the `
        + 'number, so posting without a trustworthy answer risks silently replacing a document that already '
        + 'carries it. Renumber the invoice in WooCommerce (the number is taken verbatim from '
        + '_wcpdf_invoice_number) and re-queue this order, or post it by hand and link the document to the order.'),
    }
  }

  if (!params.lookup.ok) {
    return {
      post: false,
      code: 'LEDGER_LOOKUP_UNAVAILABLE',
      retryable: true,
      reason:
        `Could not ask the ledger who holds invoice number ${invoiceNumber} before posting ${params.orderLabel}: `
        + `${params.lookup.error}. NOTHING WAS SENT — the create is update-or-create on that number, so posting `
        + 'without an answer risks silently overwriting an invoice another system already posted. This retries '
        + 'on its own once the accounting connection is reachable again.',
    }
  }

  const claims = params.lookup.claims
  // Every permission below carries the organisation that granted it. There is no route to `post: true`
  // that does not, which is what stops the caller comparing an answer against a ledger it never asked.
  const answeredByTenantId = params.lookup.tenantId
  if (claims.length === 0) return { post: true, basis: 'unclaimed', answeredByTenantId }

  // A voided document HOLDS its number but cannot be modified, so it can never be the document an
  // upsert lands on. Partitioning first is what stops an arbitrary holder being picked out of
  // several: the question "which document would this post replace?" is only ever about the live
  // ones, and if that is not exactly one document, it has no answer.
  const live = claims.filter((claim) => !UNMODIFIABLE_STATUSES.has(claim.status.toUpperCase()))
  const dead = claims.filter((claim) => UNMODIFIABLE_STATUSES.has(claim.status.toUpperCase()))
  const owned = params.ownedInvoiceId?.trim() || null

  if (live.length > 1) {
    return {
      post: false,
      code: 'NUMBER_HELD_BY_MULTIPLE_DOCUMENTS',
      retryable: false,
      reason:
        `Refusing to post ${params.orderLabel} as invoice number ${invoiceNumber}: ${live.length} live documents `
        + `in the ledger hold that number (${live.map(describeClaim).join('; ')}), so WHICH of them this `
        + 'update-or-create would replace cannot be established from here — including when one of them is ours. '
        + 'Resolve the duplicate in the accounting system (void or renumber all but one), then re-queue this '
        + `order.${describeAlsoHeldBy(dead)}`,
    }
  }

  if (live.length === 0) {
    return {
      post: false,
      code: 'NUMBER_HELD_BY_VOIDED_DOCUMENT',
      retryable: false,
      reason:
        `Refusing to post ${params.orderLabel} as invoice number ${invoiceNumber}: the ledger already holds that `
        + `number on a ${dead[0].status} document (${describeClaim(dead[0])}). The create would be a modification of `
        + 'that document, which the ledger will not accept, and reusing the number needs a human decision about '
        + `the voided one. Resolve it in the accounting system, then re-queue this order.${describeAlsoHeldBy(dead.slice(1))}`,
    }
  }

  const holder = live[0]
  if (owned && owned === holder.invoiceId) {
    return { post: true, basis: 'own-document', claimedInvoiceId: holder.invoiceId, answeredByTenantId }
  }

  if (owned) {
    return {
      post: false,
      code: 'NUMBER_HELD_BY_ANOTHER_IMS_DOCUMENT',
      retryable: false,
      reason:
        `Refusing to post ${params.orderLabel} as invoice number ${invoiceNumber}: this order is already linked to `
        + `ledger document ${owned}, but that number is held by a DIFFERENT document (${describeClaim(holder)}). `
        + 'Posting would overwrite the other document. Establish which document belongs to this order — the link '
        + `or the number is wrong — before anything is posted.${describeAlsoHeldBy(dead)}`,
    }
  }

  const attempted = params.attemptedInvoiceNumber?.trim() || null
  const attemptedNote = attempted && attempted === invoiceNumber
    ? ' NOTE: this sync row had already set out to post under this number once before, so the holder MAY be a '
      + 'document IMS created and failed to record — a lost response looks exactly like this. That is NOT proof '
      + 'of ownership: the number could equally have been taken by the other system in the same window, and '
      + 'nothing in the ledger’s answer tells the two apart (same order, same contact, same total). Check the '
      + 'document in the accounting system; if it is ours, link it to this order and the next retry will UPDATE '
      + 'it instead of replacing it.'
    : ''

  return {
    post: false,
    code: 'NUMBER_HELD_BY_FOREIGN_DOCUMENT',
    retryable: false,
    reason:
      withLedgerCheck(`Refusing to post ${params.orderLabel} as invoice number ${invoiceNumber}: the ledger ALREADY HOLDS that `
      + `number (${describeClaim(holder)}) and IMS does not own that document. The sales-invoice create is `
      + 'update-or-create on the invoice number, so this post would not duplicate — it would silently REPLACE '
      + 'that invoice. The expected cause during cutover is that the WooCommerce PDF/xeroom plugin already '
      + 'posted this order. If the existing document is the right one, leave it and cancel this sync row; if '
      + 'this order genuinely has no ledger document yet, link the correct one to the order (or void the wrong '
      + `one in the accounting system) and re-queue.${attemptedNote}${describeAlsoHeldBy(dead)}`),
  }
}
