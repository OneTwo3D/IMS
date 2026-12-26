import { db } from '@/lib/db'
import { isRefundAwaitingPayment } from '@/lib/domain/sales/refund-payment-hold'
import { isAllocatedOpeningReference } from '@/lib/domain/accounting/allocated-opening-journal'
import { allocationDebitRecreateTargets, allocationPassRaisedNoJournalByDesign } from '@/lib/domain/accounting/allocation-debit-passes'
import { toJsonInputValue } from '@/lib/db/json-input'
// decimal-boundary-ok: report-only (accounting reconciliation finding details)
import { decimalToNumber, type DecimalLike } from '@/lib/decimal'
import {
  accountingDocumentRevisionFamily,
  ASSUMED_REVISION_ORDER_TAKEOVER_ACTION,
  isDocumentRevisionAccountingSyncType,
} from './accounting-event-mirror'
// Read from the LEAF module rather than from accounting-event-mirror's re-export, for the reason
// that module's own header gives: a great many suites replace accounting-event-mirror wholesale with
// a partial `mock.module`, which turns everything it exports and the mock does not name into
// `undefined`. A `text[]` parameter that silently became `undefined` would widen this query to every
// sync type rather than fail.
import { MIRRORED_ACCOUNTING_SYNC_TYPES } from './mirrored-sync-types'
import { SHADOWED_OBLIGATION_WHERE, isShadowedObligation, mirroredPostStanding, workSlotStanding } from './ledger-standing'

/**
 * o3d-11rf r3 — the sync-row statuses that CONTRADICT a VOID mirror, i.e. work still owed.
 *
 * Deliberately NOT `MIRROR_OWNING_SYNC_STATUSES`, which is the neighbouring set and is one member
 * wider. That set answers "may this row still lay claim to the mirror?", for which SYNCED belongs:
 * a SYNCED row owns its mirror. This one answers a different question — "is there posting work here
 * that a VOID mirror is preventing?" — and a SYNCED row has already done its posting, so it is not
 * work owed and reviving the mirror is not its remedy. Stated rather than derived by subtraction,
 * because a set defined as another set minus a member reads as a variation on it, and these two are
 * answers to different questions that happen to overlap.
 */
const MIRROR_CONTRADICTING_SYNC_STATUSES = ['PENDING', 'PROCESSING'] as const
/**
 * o3d-bnp6 — THE SYNC-LOG POPULATION RECONCILIATION READS, spelled once. Work still owed is read at ANY
 * age, because a row stuck since before the lookback is exactly the one worth finding; finished work
 * (SYNCED/FAILED) is read inside the lookback only. Both the general page and the dedicated
 * unmirrored-row question take their statuses from here, so the two cannot come to mean different rows.
 */
const SYNC_LOG_WORK_OWED_STATUSES = ['PENDING', 'PROCESSING'] as const
const SYNC_LOG_WINDOWED_STATUSES = ['SYNCED', 'FAILED'] as const

/**
 * o3d-11rf r10 (Codex r10, HIGH) — EVERY CHARACTER `String.prototype.trim` STRIPS, AND ONLY THOSE.
 *
 * WHAT WENT WRONG. The contradiction join below decides, in SQL, the question `stringValue` decides
 * in TypeScript: is this payload token BLANK? `stringValue` asks JavaScript `.trim()`. The statement
 * asked `btrim(text)`, which strips ORDINARY SPACES AND NOTHING ELSE. So `_idempotencyKey: "\t"` —
 * likewise a newline, a CR, an NBSP — read as PRESENT in SQL and ABSENT in TypeScript. The two
 * derivations then took different branches: TypeScript fell through to the row key (and the legacy
 * date key beside it), while SQL selected the payload branch, disabled both fallback arms, and then
 * normalised the token itself to NULL — leaving the row with NO mirror key at all. A live row whose
 * own mirror is an unexplained VOID vanished from reconciliation entirely. The battery that was
 * supposed to prove the two derivations agree used ordinary spaces, which `btrim` happens to handle.
 *
 * THE SET IS ECMAScript's, ENUMERATED: WhiteSpace ∪ LineTerminator — tab, LF, VT, FF, CR, space,
 * NBSP, BOM, the Unicode space separators, and the two line separators. Spelled out rather than
 * described because NO SQL character class is this set — and worse, `[[:space:]]` (and `\s`, which is
 * the same class) is not a FIXED set at all: it follows the database ctype. Measured on this estate's
 * C-ctype SQL_ASCII databases it misses NBSP, the BOM, and every Unicode space separator, all of
 * which JavaScript trims; under a glibc UTF-8 ctype it additionally picks up U+0085 NEL, which
 * JavaScript does NOT trim. Wrong in both directions, and which way depends on the database it runs
 * on. `tests/domain/accounting/reconciliation.test.ts` derives the
 * set from the running engine and asserts the statement sends exactly this one, so a JavaScript that
 * one day trims one more character cannot leave this list behind quietly.
 */
const ECMASCRIPT_TRIM_CHARACTERS = [
  // WhiteSpace: the five format-control characters and the Unicode space separators (category Zs).
  '\u0009', '\u000b', '\u000c', '\ufeff',
  '\u0020', '\u00a0', '\u1680',
  '\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005', '\u2006',
  '\u2007', '\u2008', '\u2009', '\u200a', '\u202f', '\u205f', '\u3000',
  // LineTerminator: LF, CR, and the two Unicode separators. `trim` strips these too.
  '\u000a', '\u000d', '\u2028', '\u2029',
] as const

/**
 * "Every character of this value is one JavaScript would trim" — the blank test, as a POSIX regular
 * expression, and it is an ALTERNATION OF WHOLE CHARACTERS rather than a bracket class or a `btrim`
 * character set FOR A REASON.
 *
 * Every database in this estate is SQL_ASCII, where PostgreSQL's character operations are BYTE
 * operations. A character set built from the list above contains the bytes `C2` (from NBSP) and `85`
 * (from U+2005), so `btrim(v, set)` strips U+0085 NEL — which JavaScript does NOT trim — and eats
 * U+201A `‚` (bytes `E2 80 9A`) down to nothing, calling a perfectly ordinary punctuation mark blank.
 * An alternation of whole UTF-8 sequences cannot do that: UTF-8 is prefix-free and self-synchronising,
 * so a byte string matches `^(a|b|…)*$` exactly when it decodes to a sequence of those characters.
 * The same pattern is exact under a UTF8 database too, where each alternative is one character — and
 * that is the property that lets ONE statement be right on both. Both claims are proved against a
 * real database in `tests/db/reconciliation-void-mirror-contradictions.test.ts`, over the whole set
 * and over the near-miss characters that separate these spellings.
 *
 * ALL-WHITESPACE rather than trims-to-empty on purpose: they are the same question — a string trims
 * to empty exactly when every character in it is trimmable — and this spelling needs no trim.
 */
export const ECMASCRIPT_BLANK_PATTERN = `^(?:${ECMASCRIPT_TRIM_CHARACTERS.join('|')})*$`

/**
 * o3d-11rf r12 (Codex r12, HIGH) — WHICH `lower()`? THE ONE THE *DATABASE'S LOCALE* PICKS.
 *
 * r11 closed the difference between JavaScript's fold and PostgreSQL's by walking every one of the
 * 1,112,063 code points — UNDER ONE LOCALE. It did not walk locales, and `lower()` takes its
 * behaviour from the COLLATION of its argument, which for a bare column is whatever the database was
 * created with. So the closure was conditional on a fact about this estate that nothing enforced.
 *
 * WHAT THAT COSTS, MEASURED ON A REAL DATABASE rather than reasoned about. On a PostgreSQL 17
 * database created `LOCALE_PROVIDER icu ICU_LOCALE 'tr-TR'`, `lower('I')` is `ı` U+0131 DOTLESS I —
 * not `i`. `ı` is outside `[a-z0-9._:-]`, so the collapse turns it into `-`, and an ordinary
 * `referenceId` of `INV-101` derives `-nv-101` in SQL against `inv-101` in TypeScript. That is not
 * two exotic characters: it is EVERY key containing a capital `I`, so the detector loses whole
 * FAMILIES of mirrors — the false negative r11 named, at a scale r11 did not reach. Between the
 * default collation and C, `lower()` disagrees on 1,153 characters of the BMP alone on that database.
 *
 * THE PIN, AND IT IS ON THE ARGUMENT. `COLLATE "C"` inside the call — `lower(x COLLATE "C")` — sets
 * the collation `lower()` RESOLVES WITH. `lower(x) COLLATE "C"` labels the collation of the RESULT
 * and is a no-op for the fold: on that same tr-TR database it still returns `ı`. Both forms parse,
 * neither warns, and only one of them is the fix; the DB suite asserts the difference rather than
 * describing it. The same trap sits one operator away in `l."payload" ->> 'k' COLLATE "C"`, which
 * PostgreSQL parses as `->> ('k' COLLATE "C")` — the pin lands on the KEY NAME — which is why the
 * two jsonb extractions below are NOT pinned at all (see the next paragraph) rather than pinned
 * wrongly.
 *
 * `"C"` IS ALWAYS AVAILABLE, whatever the encoding: it is a built-in collation with no encoding of
 * its own, so this one statement is accepted on the estate's SQL_ASCII databases and on a UTF8 one
 * alike, and both are exercised by the DB suite.
 *
 * o3d-11rf r13 — AND THE INDEPENDENCE IS MEASURED, ON FOUR DATABASES, NOT ARGUED. Every one of the
 * 1,112,063 code points, in all four positions a key part can hold one, this normalisation against
 * `buildAccountingEventIdempotencyKey`: SQL_ASCII with libc C/C, UTF8 with libc `C.utf8`, UTF8 with
 * the PostgreSQL 17 `builtin` `C.UTF-8` provider, and UTF8 with ICU `en-US` — ZERO divergences on all
 * four, and `lower(x COLLATE "C")` returns U+212A and U+0130 unchanged on all four. That is the
 * property the pin is for: the case mapping follows the collation named on the ARGUMENT, not the
 * ctype the database was created with. It matters because `install.sh` creates the application
 * database with a bare `CREATE DATABASE`, which inherits `template1` — SQL_ASCII/C here, UTF8 with a
 * UTF-8 ctype on a stock Debian `initdb`, which is what GitHub's `postgres:16` service gives CI. The
 * DB suite's own premises had encoded the estate's answer and went red in CI for it; they now use a
 * rival that fails identically on every ctype. Under `"C"`, `lower()` folds `A`-`Z` and touches
 * nothing else — which is precisely the ASCII-only fold ASCII_FOLD_EXCEPTIONS below was written
 * against. The pin does not change what this estate computes today; it makes the estate's ctype stop
 * being load-bearing, so ASCII_FOLD_EXCEPTIONS' exhaustive walk is a statement about the STATEMENT
 * instead of about this installation.
 *
 * WHAT ELSE IN THIS STATEMENT RESOLVES A COLLATION, and what was done about each:
 *
 *   • THE FOLD — pinned. Locale-dependent, and demonstrably wrong without the pin (above).
 *   • THE COLLAPSE `[^a-z0-9._:-]+` — pinned. PostgreSQL compiles a bracket RANGE from character
 *     CODES, not from a collation's sort order, and that was measured too: across the whole BMP on
 *     the tr-TR database, the collapse gives the same answer under the default collation and under
 *     `"C"` for every character. So this pin buys nothing TODAY and is not claimed to; it is here so
 *     that reading the collapse does not require knowing that, and so a later edit reaching for a
 *     ctype-driven class (`[[:alpha:]]`, `\w`) cannot quietly make the alphabet the locale's.
 *   • `l."externalTransactionId" ~ …` — pinned, and this one is load-bearing for a second reason.
 *     It is a COLUMN, so it carries the collation that column was DECLARED with, and a
 *     nondeterministic collation (`deterministic = false`, a legitimate thing to put on a
 *     case-insensitive identifier column) makes PostgreSQL REFUSE the match outright: "nondeterministic
 *     collations are not supported for regular expressions". Unpinned, the whole reconciliation run
 *     would throw on such an installation rather than mis-read one row.
 *   • THE TWO jsonb `->>` BLANK TESTS — NOT pinned, deliberately. A jsonb extraction yields text in
 *     the DATABASE DEFAULT collation and can never inherit a column's, and a database default is
 *     always deterministic (PostgreSQL will not create a database with a nondeterministic one). The
 *     pattern is an alternation of whole literal characters with no class, no range and no
 *     case-insensitive flag, so nothing in it consults a ctype. Pinning them would buy nothing and
 *     would have to be written `(l."payload" ->> 'k') COLLATE "C"` to avoid the precedence trap above.
 *
 * WHAT THIS IS NOT. It is not an installation-wide locale contract: `install.sh` still does not
 * dictate the database's `LC_CTYPE`, and every other statement in the tree still resolves the
 * default collation. That is o3d-60v1, filed rather than folded in here, because a rule about how
 * every IMS database is CREATED and CONNECTED TO is not a reconciliation change.
 */
export const COLLATION_PIN = 'COLLATE "C"'

/**
 * o3d-11rf r11 (Codex r11, HIGH) — THE OTHER HALF OF "THE SAME STRING FUNCTION": CASE.
 *
 * `buildAccountingEventIdempotencyKey` lowercases with JavaScript `toLowerCase()`, which is UNICODE
 * case mapping. The statement below lowercases with PostgreSQL `lower()` — pinned by COLLATION_PIN
 * to `"C"`, under which it is an ASCII operation: it folds `A`-`Z` and leaves every other character
 * exactly as it found it. So the two functions do not compute the same thing, and r10's tab is the
 * same defect in a different dress.
 *
 * MOST OF THAT DIFFERENCE IS HARMLESS AND IT IS WORTH SAYING WHY, because it is what makes the fix
 * small enough to be exhaustive. After folding, the normaliser COLLAPSES every run of characters
 * outside `[a-z0-9._:-]` to a single `-`. A difference between the two foldings can therefore only
 * SURVIVE when one of them produces a character INSIDE that alphabet and the other does not: `Á`
 * lowercases to `á` in JavaScript and stays `Á` in SQL, and both collapse to `-`, so nothing about
 * the key changes. Case mappings never produce digits or punctuation, so "inside that alphabet"
 * means "an ASCII letter" — and Unicode contains exactly TWO characters whose lowercase form
 * contains an ASCII letter while the character itself is not ASCII:
 *
 *   • U+212A KELVIN SIGN, whose lowercase is `k`.
 *   • U+0130 LATIN CAPITAL LETTER I WITH DOT ABOVE, whose FULL lowercase is `i` + U+0307 COMBINING
 *     DOT ABOVE — two characters, which is why no 1:1 mapping (`translate`) can express it.
 *
 * THAT CLOSURE IS NOT ASSERTED FROM MEMORY. `tests/domain/accounting/reconciliation.test.ts` walks
 * EVERY code point of the running engine, normalises it standalone and embedded under both foldings,
 * and asserts the set that disagrees is exactly this table — so a future JavaScript, or a future
 * Unicode, that adds a third goes RED here instead of quietly parting the two derivations again.
 *
 * WHAT IT COST TO GET WRONG, and it is the reason this is not a curiosity. `referenceId = 'İ'`
 * builds the key part `i` in TypeScript and NOTHING in SQL — the part normalises to empty, `nullif`
 * makes the whole concatenation NULL, and the row derives no key at all. Its unexplained VOID mirror
 * then owns nothing, pairs with no live row, and drops out of the report: a FALSE NEGATIVE in a
 * detector, which is the one failure a detector may not have.
 *
 * SUBSTITUTED BEFORE `lower()`, NOT AFTER, and with `replace()` rather than a character set.
 *
 * BEFORE, because it keeps the substitution independent of what `lower()` does — and the difference
 * was measured, not reasoned. On a PostgreSQL 17 database created with `LOCALE_PROVIDER builtin
 * BUILTIN_LOCALE 'C.UTF-8'`, an UNPINNED `lower()` folds U+212A to `k` on its own and U+0130 to a
 * BARE `i` (simple case mapping, where JavaScript uses the full one and produces `i` + U+0307).
 * Substituting AFTER the fold would hand `lower()` the two characters it gets wrong and then look
 * for originals that are no longer there. r12's COLLATION_PIN now settles what `lower()` does on
 * every installation, so the order is no longer what carries the property — but the order is still
 * the one that does not depend on the pin being right, and the DB suite runs this against a
 * SQL_ASCII database and a tr-TR UTF8 one alike.
 *
 * WITH `replace()`, because it matches a SUBSTRING: on a SQL_ASCII database the search is a byte
 * string, and UTF-8 is prefix-free and self-synchronising, so a byte match can only land on a real
 * character boundary — the same property that lets ECMASCRIPT_BLANK_PATTERN be an alternation of
 * whole characters. `translate()` could not be used even if the mapping were 1:1: it is a BYTE set
 * here and would tear these sequences apart.
 */
const ASCII_FOLD_EXCEPTIONS = [
  ['\u212a', '\u006b'],
  ['\u0130', '\u0069\u0307'],
] as const

/** The table above, flattened the way the statement sends it, for the test that reads it back. */
export const ASCII_FOLD_EXCEPTION_PARAMETERS: readonly string[] = ASCII_FOLD_EXCEPTIONS.flat()

export type AccountingReconciliationSeverity = 'warning' | 'critical'
export type AccountingReconciliationRunStatus = 'COMPLETED' | 'FAILED' | 'PARTIAL'
export type AccountingReconciliationFindingStatus = 'OPEN' | 'RESOLVED' | 'ACCEPTED'

export type AccountingReconciliationFinding = {
  severity: AccountingReconciliationSeverity
  code: string
  orderId?: string
  shipmentId?: string
  refundId?: string
  syncLogId?: string
  accountingEventId?: string
  message: string
  details: unknown
}

export type AccountingReconciliationReport = {
  runId?: string
  checkedAt: string
  fromDate: string
  toDate: string
  persisted?: boolean
  findings: AccountingReconciliationFinding[]
  summary: {
    total: number
    warning: number
    critical: number
  }
}

type SourceOrderRow = {
  id: string
  orderNumber: string | null
  externalOrderNumber: string | null
  status: string
  refundStatus: string
  revenueDeferredDate: Date | string | null
  inventoryAllocatedDate: Date | string | null
  // o3d-0qoo: the exact A1/A2 batch referenceIds stamped on the row in the same
  // transaction as the stage stamps. Optional so pure-evaluator fixtures compile;
  // the Prisma select always provides them. Null/absent = pre-migration row, which
  // has nothing but the stamp and so falls back to the derived key.
  revenueDeferredBatchRef?: string | null
  inventoryAllocatedBatchRef?: string | null
  /**
   * o3d-gzfm: the raw `SalesOrder.allocationBatchPasses` pass history. `inventoryAllocatedBatchRef`
   * names only the LATEST A2 pass, so the earlier batches an order's cumulative debit spans are read
   * from here. Optional for pure-evaluator fixtures; absent means one batch (the current stamp).
   */
  allocationBatchPasses?: unknown
}

type SourceShipmentRow = {
  id: string
  orderId: string
  shipmentJournalDate: Date | string | null
  // o3d-0qoo: the exact Group-B batch referenceId (pairs with shipmentJournalDate).
  shipmentJournalBatchRef?: string | null
}

type SourceRefundRow = {
  id: string
  orderId: string
  creditNoteNumber: string | null
  accountingCreditNoteId: string | null
  totalBase: DecimalLike
  accountingRetrySyncs: unknown
  // scjz.70: revenue-only chargeback — credit note only, no COGS/unearned reversal.
  // Optional: the Prisma select always provides it; absent is a normal refund.
  chargeback?: boolean
  // scjz.71: durable — whether a COGS/unearned reversal was staged for this refund.
  reversalStaged?: boolean
  /** A refund that waits for its payment (lib/domain/sales/refund-payment-hold.ts) has no credit note or revenue journal to evidence yet. */
  paymentState?: string | null
}

type AccountingSyncLogRow = {
  id: string
  connector: string
  type: string
  status: string
  referenceType: string
  referenceId: string
  externalTransactionId: string | null
  payload: unknown
  /**
   * o3d-anu8 — HOW this row reached its status. NULL is the connector's own writeback;
   * `OPERATOR_ASSERTION` means a human typed the outcome in and IMS verified nothing (see
   * lib/domain/accounting/sync-row-settlement.ts). Read from the COLUMN, never from the note the
   * settlement also writes into `errorMessage`: a note is free text an operator can edit, and a
   * parse of it has no way to say "I could not tell".
   */
  settlementBasis: string | null
  /**
   * o3d-1e7sl (D6): the canceller's pre-call proof, the fourth column `ledgerStanding` reads. Optional here
   * because the only reading this report makes of a sync row (`workSlotStanding`) never consults it; the
   * loader selects it anyway so the row is a COMPLETE `LedgerStandingRow` and the next reader cannot get a
   * silently weaker verdict from a partial one.
   */
  abandonedBeforeRemoteCall?: boolean | null
}

type AccountingEventRow = {
  id: string
  type: string
  sourceEntityType: string
  sourceEntityId: string
  businessDate: Date | string
  status: string
  idempotencyKey: string
  externalSystem: string | null
  externalId: string | null
  /**
   * o3d-11rf r3 — WHY this event is VOID, when a writer said. NULL means NO WRITER SAID, which is
   * never revivable (see lib/domain/accounting/accounting-event-void-basis.ts) — so a NULL here on a
   * VOID row that a live sync row still contradicts is a document nothing will ever post and nothing
   * else in the product reports. That is what `addUnclassifiedVoidMirrorFindings` below exists for.
   *
   * Optional so the pure-evaluator fixtures that predate the column still compile and still mean what
   * they meant; `collectAccountingReconciliationRows` always selects it. Absent reads the same as
   * NULL here, deliberately: both are "no writer said", which is the whole condition being reported.
   */
  voidBasis?: string | null
  /**
   * o3d-1e7sl (D6): HOW the event came to be POSTED (`mirroredPostStanding`). Optional for the fixtures that
   * predate the column; `collectAccountingReconciliationRows` always selects it. Absent reads UNRECORDED.
   */
  postBasis?: string | null
}

/**
 * o3d-cvj9 r7 (Codex r7, HIGH): an audit entry recording that a document's external identifier moved
 * between event rows on an order NOTHING ESTABLISHED — the live mirror's assumed takeover.
 *
 * The mirror has to answer such a pair one way or the other (see the `acceptAssumedOrder` block in
 * `updateMirroredAccountingEventStatus` for why declining is the opposite guess rather than no
 * guess), and it answers in the direction that converges. What it must not do is answer silently:
 * the claim it moved is the money's document identity, and until this dataset existed nothing in the
 * product listed the documents it had moved. That is the whole reason this is read here.
 */
type RevisionClaimLogRow = {
  id: string
  accountingEventId: string
  action: string
  metadata: unknown
  createdAt: Date | string
}

/**
 * o3d-11rf r4 (Codex r4, HIGH) — ONE CONTRADICTION, as the database found it.
 *
 * A VOID mirror no writer classified, together with EVERY live unposted sync row THAT OWNS IT — i.e.
 * whose own `mirroredAccountingEventIdempotencyKeys` names this event, not merely rows that share the
 * document. Both halves come out of a single grouped join, so the pairing is a property of the query
 * rather than of what happened to survive two independent caps.
 *
 * o3d-11rf r9: "owns it" is the r9 repair. Sharing the document was what this used to mean, and a
 * document has many attempts with many mirrors between them.
 */
type VoidMirrorContradictionRow = {
  accountingEventId: string
  /** The event's `externalSystem`, which is the sync row's `connector`. */
  connector: string | null
  /** The event's `type`, which is the sync row's `type`. */
  syncType: string
  /** The event's `sourceEntityType`/`sourceEntityId`, which are the sync row's reference pair. */
  referenceType: string
  referenceId: string
  idempotencyKey: string
  /** Every contradicting sync row, by id, ascending. */
  syncLogIds: string[]
  /** The distinct statuses those rows are in, ascending. */
  syncLogStatuses: string[]
}

export type VoidMirrorContradictions = {
  /** The bounded page — at most `MAX_VOID_MIRROR_CONTRADICTIONS` entries, one per VOID event. */
  rows: VoidMirrorContradictionRow[]
  /**
   * How many contradicting VOID events EXIST — counted by the same statement that produced the page,
   * over the same snapshot, so `total > rows.length` is exact rather than a "there may be more".
   */
  total: number
}

/**
 * o3d-bnp6 — ONE SYNC ROW OF A MIRRORED TYPE THAT NO ACCOUNTING EVENT MIRRORS, as the database found it.
 *
 * "Mirrors" means: an event of any status whose (externalSystem, type, sourceEntityType,
 * sourceEntityId) EQUALS this row's (connector, type, referenceType, referenceId), column by column,
 * exactly. It is asked of the whole `accounting_events` table rather than of a 10,000-row page of it.
 * That is the test `old_sync_log_without_mirrored_event` meant, but not quite the one it ran; see
 * collectUnmirroredSyncLogs for the three places the two differ and why none of them is reachable.
 */
type UnmirroredSyncLogRow = {
  syncLogId: string
  connector: string
  type: string
  status: string
  referenceType: string
  referenceId: string
  createdAt: Date | string
}

export type UnmirroredSyncLogs = {
  /** The bounded page — at most `MAX_UNMIRRORED_SYNC_LOGS` rows, OLDEST first. */
  rows: UnmirroredSyncLogRow[]
  /** How many such rows EXIST, counted by the same statement over the same snapshot. */
  total: number
}

export type AccountingReconciliationRows = {
  salesOrders: SourceOrderRow[]
  shipments: SourceShipmentRow[]
  refunds: SourceRefundRow[]
  syncLogs: AccountingSyncLogRow[]
  accountingEvents: AccountingEventRow[]
  /**
   * Optional so the pure-evaluator fixtures that predate it still compile and still mean what they
   * meant; `collectAccountingReconciliationRows` always provides it. Absent is NOT the same as empty
   * for the row-cap check below, which is why that check skips it rather than reading `?.length ?? 0`
   * — a dataset that was never read has not "returned zero rows".
   */
  revisionClaimLogs?: RevisionClaimLogRow[]
  /**
   * o3d-11rf r4 — the unclassified-VOID contradictions, ALREADY PAIRED BY THE DATABASE. Not a page of
   * events and a page of sync rows for this file to pair up: see `collectVoidMirrorContradictions`.
   *
   * Optional for the same reason as `revisionClaimLogs` — the pure-evaluator fixtures predate it —
   * and absent means THE DATASET WAS NOT READ, which is not the same as "there are none". The
   * evaluator therefore reports nothing at all when it is absent rather than reporting zero
   * contradictions, and `collectAccountingReconciliationRows` always provides it.
   */
  voidMirrorContradictions?: VoidMirrorContradictions
  /**
   * o3d-gzfm: the start of the window this report's rows were read over. An EARLIER A2 pass whose batch
   * is dated before it is not asked about (its log may be outside what was read, so "no event" could not
   * be told from "not loaded"). Optional: absent means no bound.
   */
  historicalBatchCutoff?: Date | null
  /**
   * o3d-bnp6 — the sync rows no accounting event mirrors, ALREADY FILTERED BY THE DATABASE over the
   * whole of both tables. Not something for this file to work out from `syncLogs` and
   * `accountingEvents`: those are 10,000-row pages, and the sync-log page is newest-first, so the old
   * rows this check exists for were the first to fall off it. See `collectUnmirroredSyncLogs`.
   *
   * Optional for the same reason as `voidMirrorContradictions`, and absent means NOT READ: the
   * evaluator then reports nothing for this check rather than re-deriving it from the pages, because
   * a fallback to the pages would be the defect this replaced, silently back for any caller that
   * forgot the dataset.
   */
  unmirroredSyncLogs?: UnmirroredSyncLogs
  /**
   * The sync-log external references that are a real duplicate, decided over the WHOLE eligible set
   * by `collectDuplicateSyncLogReferences` — not over the 10,000-row `syncLogs` page, where a pair
   * with one member on the page and one off it was never seen. Optional because the pure-evaluator
   * fixtures predate it; when absent the evaluator falls back to the `syncLogs` page it was given.
   */
  duplicateSyncLogReferences?: DuplicateSyncLogReference[]
}

export type DuplicateSyncLogReference = { reference: string; logIds: string[] }

type AccountingReconciliationClient = {
  /**
   * o3d-11rf r4 (Codex r4, HIGH) — REQUIRED, not optional, and deliberately so.
   *
   * The unclassified-VOID contradictions, and since o3d-bnp6 the sync rows no event mirrors, are the
   * datasets here that CANNOT be assembled from the capped per-table pages below (see
   * `collectVoidMirrorContradictions` and `collectUnmirroredSyncLogs` for why). A client that did
   * not offer this would silently produce a report with those checks missing, which is the same
   * defect one level up. Making it required means a caller has to say out loud that it cannot answer.
   */
  $queryRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>
  salesOrder: {
    findMany(args: unknown): Promise<SourceOrderRow[]>
  }
  shipment: {
    findMany(args: unknown): Promise<SourceShipmentRow[]>
  }
  salesOrderRefund: {
    findMany(args: unknown): Promise<SourceRefundRow[]>
  }
  accountingSyncLog: {
    findMany(args: unknown): Promise<AccountingSyncLogRow[]>
  }
  accountingEvent: {
    findMany(args: unknown): Promise<AccountingEventRow[]>
  }
  accountingEventLog: {
    findMany(args: unknown): Promise<RevisionClaimLogRow[]>
  }
}

type PersistedAccountingReconciliationFinding = {
  id: string
  runId: string
  severity: string
  code: string
  entityType: string | null
  entityId: string | null
  message: string
  details: unknown
  status: string
  statusUpdatedAt: Date | string | null
  statusUpdatedBy: string | null
  createdAt: Date | string
}

type PersistedAccountingReconciliationRun = {
  id: string
  fromDate: Date | string | null
  toDate: Date | string | null
  status: string
  totalCount: number
  warningCount: number
  criticalCount: number
  createdAt: Date | string
  /**
   * o3d-11rf r5: the run's truncation sentinels, or `null` for a run written before the column
   * existed. `null` is UNKNOWN completeness, not "complete" — see the migration.
   */
  truncations?: unknown
  findings?: PersistedAccountingReconciliationFinding[]
  _count?: { findings: number }
}

type AccountingReconciliationPersistenceClient = {
  $transaction?<T>(fn: (tx: AccountingReconciliationPersistenceClient) => Promise<T>): Promise<T>
  accountingReconciliationRun: {
    create(args: unknown): Promise<PersistedAccountingReconciliationRun>
    findMany(args: unknown): Promise<PersistedAccountingReconciliationRun[]>
  }
  accountingReconciliationFinding: {
    createMany(args: unknown): Promise<{ count: number }>
    findUnique(args: unknown): Promise<PersistedAccountingReconciliationFinding | null>
    update(args: unknown): Promise<PersistedAccountingReconciliationFinding>
  }
}

export const ACCOUNTING_RECONCILIATION_FINDING_STATUSES = ['OPEN', 'RESOLVED', 'ACCEPTED'] as const
export const MAX_RECONCILIATION_LIST_RUNS = 100
export const MAX_RECONCILIATION_FINDINGS_PER_RUN = 500

/**
 * o3d-11rf r5 (Codex r4, HIGH) — THE FINDINGS WHOSE WHOLE CONTENT IS "THIS REPORT IS INCOMPLETE",
 * and why they may not be left to compete for the budget they describe.
 *
 * WHAT CODEX FOUND. r3 bounded the contradiction query at `MAX_RECONCILIATION_FINDINGS_PER_RUN`
 * precisely so nothing is written that the run view cannot render — and then appended the truncation
 * warning AFTER the loop, making 501 rows for a 500-row page. The row most likely to be dropped is
 * the one saying the list is short. r3's stated guarantee — "a short list with no truncation finding
 * beside it proves the list is complete" — is therefore FALSE at exactly the boundary it was written
 * for, and a mechanism that can be discarded for being one row too many is not a mechanism.
 *
 * IT IS NOT FIXABLE BY ORDERING, WHICH IS WHY THE REMEDY IS STRUCTURAL. A run's findings are written
 * by ONE `createMany` inside ONE transaction, and `createdAt` defaults to CURRENT_TIMESTAMP — in
 * PostgreSQL, transaction start time. Every finding of a run shares one `createdAt`, so the reader's
 * `orderBy: { createdAt: 'asc' }, take: 500` has nothing to order by and returns whichever 500 the
 * plan emits. "Prioritise the sentinel" would need a priority column and an ORDER BY on it. Given a
 * migration either way, the honest place for the fact is the RUN — where it is returned with the run
 * row, including to the cheap list view that asks for no findings at all.
 *
 * A REGISTRY, AND THE PRODUCERS SPELL THEIR CODE FROM IT. `addRowCapFindings`,
 * `addUnclassifiedVoidMirrorFindings` and `addUnmirroredSyncLogFindings` take their `code` from these
 * constants, so the string at the push site IS the entry here and the two cannot drift apart. A NEW sentinel still has to be added
 * by hand — no mechanism enforces that — which is why this note names the property to look for:
 * a finding that describes the completeness of the report rather than a defect in the data.
 */
export const RECONCILIATION_ROW_CAP_REACHED = 'reconciliation_row_cap_reached'
export const VOID_MIRROR_CONTRADICTIONS_TRUNCATED = 'void_mirror_basis_unknown_contradictions_truncated'
/** o3d-bnp6: more sync rows without a mirrored event exist than the report lists. See addUnmirroredSyncLogFindings. */
export const UNMIRRORED_SYNC_LOGS_TRUNCATED = 'old_sync_log_without_mirrored_event_truncated'
export const RECONCILIATION_TRUNCATION_FINDING_CODES: ReadonlySet<string> = new Set([
  RECONCILIATION_ROW_CAP_REACHED,
  VOID_MIRROR_CONTRADICTIONS_TRUNCATED,
  UNMIRRORED_SYNC_LOGS_TRUNCATED,
])

/** One truncation sentinel, lifted onto the run row. Carries the message so it needs no re-rendering. */
export type AccountingReconciliationTruncation = {
  code: string
  message: string
  details: unknown
}

/**
 * The run-level incompleteness record. Returns `[]` — never `null` — when nothing was truncated:
 * `[]` says "asked and answered", and only a run written before the column existed may say nothing.
 */
export function reconciliationTruncations(
  findings: readonly AccountingReconciliationFinding[],
): AccountingReconciliationTruncation[] {
  return findings
    .filter((finding) => RECONCILIATION_TRUNCATION_FINDING_CODES.has(finding.code))
    .map((finding) => ({ code: finding.code, message: finding.message, details: finding.details }))
}

/**
 * o3d-11rf r6 (Codex r5, HIGH) — THE ONE PLACE THE `truncations` COLUMN IS INTERPRETED.
 *
 * WHAT WENT WRONG WITHOUT IT. r5 gave the column a three-way meaning — NULL is "nobody recorded
 * this", `[]` is "recorded, nothing was truncated", a non-empty array is "recorded, and here is what
 * was lost" — and then left every reader to remember it. NULL is the state of EVERY row on the
 * deploy that ships the column, and of every row a predecessor binary writes while it is still
 * serving across that deploy, so a reader that treats NULL as "nothing was truncated" is not making
 * a rare mistake: it is wrong about the ordinary case. That conflation — unknown completeness read
 * as proven completeness — is what this function exists to make unavailable.
 *
 * WHY A FUNCTION AND NOT A CONVENTION. "Remember that NULL is not `[]`" is a rule enforced by
 * whoever remembers it, and this branch missed it once already.
 * The remedy is to delete the representation that allows the mistake: readers are handed this
 * DISCRIMINATED UNION rather than the raw JSON, so `state` is not something they may skip past to
 * get at an array — the array only exists on the branches where it means something, and `unknown`
 * carries `null` in its place. A `switch` on `state` with a `never` default makes a reader that
 * forgets the unknown case a COMPILE error rather than a silent green.
 *
 * AN UNREADABLE PAYLOAD IS UNKNOWN, NOT COMPLETE. The column is `Json?`, so a row can hold something
 * that is neither NULL nor an array of sentinels — a shape from a future writer, or a corrupted
 * value. Nothing about such a row proves the run was complete, so it fails closed to `unknown` with
 * `reason: 'unreadable'` to distinguish it from an honestly-silent predecessor row. The one thing it
 * may never do is answer "yes, complete".
 */
export type AccountingReconciliationCompleteness =
  | {
    readonly state: 'unknown'
    /**
     * `not-recorded`: NULL, a run predating the column. `unreadable`: a payload we cannot parse.
     */
    readonly reason: 'not-recorded' | 'unreadable'
    readonly truncations: null
  }
  | { readonly state: 'complete'; readonly truncations: readonly [] }
  | { readonly state: 'truncated'; readonly truncations: readonly AccountingReconciliationTruncation[] }

/** Interpret a run row's `truncations` column. The ONLY sanctioned reading of that column. */
export function readReconciliationCompleteness(raw: unknown): AccountingReconciliationCompleteness {
  if (raw === null || raw === undefined) {
    return { state: 'unknown', reason: 'not-recorded', truncations: null }
  }
  if (!Array.isArray(raw)) return { state: 'unknown', reason: 'unreadable', truncations: null }

  const entries: AccountingReconciliationTruncation[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { state: 'unknown', reason: 'unreadable', truncations: null }
    }
    const { code, message, details } = entry as Record<string, unknown>
    if (typeof code !== 'string' || code.length === 0 || typeof message !== 'string') {
      return { state: 'unknown', reason: 'unreadable', truncations: null }
    }
    entries.push({ code, message, details })
  }

  return entries.length === 0
    ? { state: 'complete', truncations: [] }
    : { state: 'truncated', truncations: entries }
}

export const DEFAULT_RECONCILIATION_LOOKBACK_DAYS = 90
const MAX_RECONCILIATION_ROWS = 10_000
/**
 * o3d-11rf r4 (Codex r4, HIGH) — THE BOUND ON THE CONTRADICTION QUERY, and why it is this number.
 *
 * Not `MAX_RECONCILIATION_ROWS`. That cap bounds a general page which is filtered afterwards, and
 * spending 10,000 rows to find a handful is exactly the shape this replaced. This one bounds a set
 * that is ALREADY only contradictions, so the question it answers is different: how many of these can
 * a person actually be shown?
 *
 * The answer is `MAX_RECONCILIATION_FINDINGS_PER_RUN` — the number of findings the run view will
 * display AT ALL. Past it, an extra row is not an extra finding an operator can read; it is a row
 * that is written and then never rendered. So the bound is derived from that number rather than
 * picked, and what sits beyond it is reported as an exact COUNT instead
 * (`void_mirror_basis_unknown_contradictions_truncated`), which is information the operator can act
 * on where a longer unreadable list is not.
 *
 * A run that fills this bound is a systemic breakage, not a work queue: 500 documents nothing will
 * ever post is a decision about whatever is producing unrecorded voids, not 500 individual judgements.
 */
export const MAX_VOID_MIRROR_CONTRADICTIONS = MAX_RECONCILIATION_FINDINGS_PER_RUN
/**
 * o3d-bnp6 — THE BOUND ON THE UNMIRRORED-SYNC-ROW QUESTION, for the reason MAX_VOID_MIRROR_CONTRADICTIONS
 * gives: it bounds a set that is ALREADY only findings, so the question is how many a person can be
 * shown, and past the number the run view renders at all an extra row is written and never read. What
 * lies beyond it is reported as an exact COUNT (`UNMIRRORED_SYNC_LOGS_TRUNCATED`), and lifted onto the
 * run's `truncations` so a short list cannot read as a complete one.
 */
export const MAX_UNMIRRORED_SYNC_LOGS = MAX_RECONCILIATION_FINDINGS_PER_RUN
// Refunded orders are picked up by the refundStatus OR-branch in the source query;
// this set is now purely terminal lifecycle statuses.
const TERMINAL_SALES_ORDER_STATUSES = ['CANCELLED', 'COMPLETED', 'DELIVERED'] as const
// PENDING/PROCESSING are intentional evidence: reconciliation distinguishes
// "queued but not mirrored" from "no accounting path was ever scheduled".

// Document sync events are mirrorable, but their source checks are document-specific rather than DailyBatch source-key checks.
const SOURCE_TRACKED_EVENT_TYPES = new Set([
  'DAILY_BATCH_REVENUE_DEFERRAL',
  'DAILY_BATCH_INVENTORY_ALLOC',
  'DAILY_BATCH_GROUP_B',
  'COGS_REVERSAL',
  'UNEARNED_REV_REVERSAL',
])

const REFUND_REVERSAL_TYPES = new Set([
  'COGS_REVERSAL',
  'UNEARNED_REV_REVERSAL',
])

// The three SOURCE_TRACKED types whose sourceEntityId is a daily-batch reference, i.e. the only ones
// a digest can ever be on. COGS_REVERSAL / UNEARNED_REV_REVERSAL are keyed on a refund or shipment id
// and must never be bridged.
const DAILY_BATCH_EVENT_TYPES = new Set([
  'DAILY_BATCH_REVENUE_DEFERRAL',
  'DAILY_BATCH_INVENTORY_ALLOC',
  'DAILY_BATCH_GROUP_B',
])

// Live Xero daily-batch logs carry a digest-suffixed referenceId
// (buildDailyBatchReferenceId -> `<group>-<date>-<8 hex>`), and accounting-event-mirror copies that
// string verbatim into AccountingEvent.sourceEntityId. A bare `<group>-<date>` (no digest) is also tolerated.
// Same rule, same regex, same reason as invariants.ts stripDailyBatchDigest (scjz.37).
function stripDailyBatchDigest(sourceEntityId: string): string {
  return sourceEntityId.replace(/-[0-9a-f]{8}$/, '')
}

function dateKey(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = typeof value === 'string' ? new Date(value) : value
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString().slice(0, 10)
}

/**
 * The DailyBatch sourceEntityId to reconcile a staged row against, in BOTH
 * directions (forward: does an event exist for this source? reverse: does this
 * event have a source?). Both must use this one key or a single journal can
 * produce a `source_*_without_event` and an `event_without_source` at once.
 *
 * o3d-0qoo: prefer the referenceId persisted on the row. AccountingEvent.sourceEntityId
 * is copied verbatim from AccountingSyncLog.referenceId by accounting-event-mirror,
 * so the persisted ref is exactly the string the mirrored event carries. That fixes
 * two distinct mismatches at once:
 *  - the midnight crossing (batch date captured once at run start, stage stamps written
 *    with later new Date() calls, so the derived date can be the following day);
 *  - Xero's digest suffix — this module has no digest stripping at all, so a derived
 *    bare `A1-<date>` NEVER equalled the mirrored `A1-<date>-<8 hex>`, and every Xero
 *    daily batch double-reported (both directions) even without a midnight crossing.
 *
 * The derive-from-stamp fallback stays for pre-migration rows, which carry no ref and
 * never will.
 *
 * o3d-ecow: and THOSE rows are why the answer says which path produced it. A derived key is bare, the
 * Xero event it should match is digest-suffixed, and nothing here stripped a digest — so on Xero every
 * legacy daily batch reported TWICE, a `source_*_without_event` going forward and an
 * `event_without_source` coming back, with no midnight crossing needed. `digestBridged` marks the keys
 * that may be matched against a digest-stripped event id, and it is true ONLY on the derived path: a
 * persisted ref is the literal referenceId the batch wrote, so bridging it would widen the match past
 * the single journal it names. Exactly the split invariants.ts draws between its `exact` and
 * `digestBridged` indexes, from the same premise.
 */
function dailyBatchSourceEntityId(
  group: 'A1' | 'A2' | 'B',
  persistedReferenceId: string | null | undefined,
  stagedAt: Date | string | null,
): { sourceEntityId: string; digestBridged: boolean } | null {
  const persisted = persistedReferenceId?.trim()
  if (persisted) return { sourceEntityId: persisted, digestBridged: false }
  const key = dateKey(stagedAt)
  return key ? { sourceEntityId: `${group}-${key}`, digestBridged: true } : null
}

/**
 * o3d-gzfm: the A2 batch references of an order's EARLIER passes (everything the pass history names
 * other than the current stamp), bounded by the same retention window the surface reads over.
 * Enumeration is `allocationDebitRecreateTargets`, the one the recreate sweep uses, so the two cannot
 * disagree about which batches an order contributed to.
 */
function earlierA2PassBatchRefs(order: SourceOrderRow, currentRef: string, retentionCutoff: Date | null): string[] {
  if (order.allocationBatchPasses == null) return []
  const targets = allocationDebitRecreateTargets({
    allocationBatchAmount: null,
    allocationBatchPasses: order.allocationBatchPasses,
    inventoryAllocatedBatchRef: order.inventoryAllocatedBatchRef?.trim() || null,
    inventoryAllocatedDate: null,
  }, { retentionCutoff })
  return targets
    .flatMap((target) => (target.batchRef && target.batchRef !== currentRef ? [target.batchRef] : []))
    // A pass that raised no journal by design has nothing to be missing.
    .filter((ref) => !allocationPassRaisedNoJournalByDesign(order.allocationBatchPasses, ref))
}

function eventKey(input: {
  externalSystem?: string | null
  type: string
  sourceEntityType: string
  sourceEntityId: string
}): string {
  return [
    input.externalSystem ?? '*',
    input.type,
    input.sourceEntityType,
    input.sourceEntityId,
  ].join('|')
}

function sourceKey(type: string, sourceEntityType: string, sourceEntityId: string): string {
  return [type, sourceEntityType, sourceEntityId].join('|')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function retrySyncTypes(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set()
  return new Set(value.flatMap((entry) => (
    isRecord(entry) && typeof entry.type === 'string' ? [entry.type] : []
  )))
}

/**
 * A LIVE SYNC ROW IS EVIDENCE ONLY WHEN THE CONNECTOR PUT IT THERE (o3d-anu8).
 *
 * This function is the reason a "no accounting evidence for this refund/order" finding is NOT
 * raised: a live row for the right (type, reference) is taken as proof that the document either
 * reached the ledger or is on its way there. That reading holds for a row the processor wrote,
 * because the processor only writes SYNCED after the ledger answered.
 *
 * It does not hold for a row an OPERATOR settled. `buildSettlementData` writes SYNCED plus a
 * document id the operator TYPED — no call was made, no document was read — so an asserted row
 * silences exactly the finding that would have told somebody to go and look. Reconciliation exists
 * to surface disagreements between IMS and the ledger, and an unverified claim of agreement is not
 * an agreement.
 *
 * So an asserted row does not count as evidence here. That can OVER-report — the operator may well
 * have been right — and over-reporting is the safe direction for this report in exactly the way
 * `aggregatePaymentSyncRows` already argues: a spurious "check this" costs a look, a spurious
 * silence costs a reconciliation nobody knows to do.
 */
/**
 * THE STANDING A POSTING'S SYNC ROWS GIVE AN OBLIGATION - THREE STATES, NOT TWO.
 *
 *   'live'    a row the connector put there holds the work slot (or the ledger answered): the obligation is COVERED.
 *   'shadow'  the only row is a SHADOW the producer-side hold recorded INSTEAD of producing the posting
 *             (`HELD_SHADOW`, nothing sent). The obligation was seen and deliberately not produced because another writer
 *             owns the operation in the current phase. It is not MISSING (nothing is owed to IMS's queue, so nothing
 *             to re-enqueue) and it is not COVERED either: IMS did not send it, and nothing here says the owner wrote
 *             it. It is HELD and UNVERIFIED, and the report says so (see `refundEvidenceStanding`).
 *   'none'    no row for this posting at all.
 *
 * A live row beats a shadow: if the posting was later produced (or a shadow sits beside a queued row), it is covered.
 * This used to be a boolean that answered `true` for a shadow, which silenced the "no evidence for this refund"
 * finding for an obligation no one had verified.
 */
type SyncLogEvidence = 'live' | 'shadow' | 'none'

function syncLogEvidence(
  syncLogs: AccountingSyncLogRow[],
  params: { type: string; referenceType: string; referenceId: string },
): SyncLogEvidence {
  let shadow = false
  for (const log of syncLogs) {
    if (
      log.type !== params.type ||
      log.referenceType !== params.referenceType ||
      log.referenceId !== params.referenceId
    ) continue
    // Asked of the ledger-standing module, not re-derived from the basis.
    if (isShadowedObligation({
      status: log.status,
      externalTransactionId: log.externalTransactionId,
      settlementBasis: log.settlementBasis,
      abandonedBeforeRemoteCall: log.abandonedBeforeRemoteCall ?? null,
    })) {
      shadow = true
      continue
    }
    // o3d-1e7sl (D6): ASKED OF THE LEDGER-STANDING MODULE. A row is evidence when it holds the work slot (PENDING /
    // PROCESSING / SYNCED) AND the claim is not an operator's: `asserted` is true exactly when the occupant's
    // standing rests on a typed id. The two halves used to be a hand-written status set beside a basis test.
    const slot = workSlotStanding({
      status: log.status,
      externalTransactionId: log.externalTransactionId,
      settlementBasis: log.settlementBasis,
      abandonedBeforeRemoteCall: log.abandonedBeforeRemoteCall ?? null,
    })
    if (slot.slot === 'OCCUPIED' && !slot.asserted) return 'live'
  }
  return shadow ? 'shadow' : 'none'
}

function refundLabel(refund: SourceRefundRow): string {
  return refund.creditNoteNumber ?? refund.id
}

function orderLabel(order: SourceOrderRow): string {
  return order.orderNumber ?? order.externalOrderNumber ?? order.id
}

/**
 * The DISTINCT daily-batch journals a bare `<group>-<date>` key would match once the digest is
 * stripped off the events (o3d-ecow round 2, finding 3).
 *
 * The bridge takes the DIGEST off, and the digest is the only thing that tells two journals of the
 * same group and date apart. So on a day that was SPLIT — `A1-D-aaaa` and `A1-D-bbbb` — the bare key
 * matches both, and one of them satisfies the existence check the other should have failed:
 *
 *   forward  a legacy row whose journal (bbbb) was never mirrored is vouched for by aaaa's event, so
 *            a missing journal is not reported;
 *   reverse  a duplicate or orphaned event (bbbb) is vouched for by the source rows of aaaa, so the
 *            extra journal is not reported either.
 *
 * That is the same trap `dailyBatchLiveRefs` (daily-batch-reference.ts) refuses for the recreate
 * sweep, arriving here through the other door. It cannot be fixed by matching harder: a legacy row
 * carries no reference at all, so nothing in it can pick between the candidates. What it CAN do is
 * stop claiming to have decided — callers turn an ambiguous bridge into an explicit finding naming
 * every candidate, instead of a silent pass.
 */
function bridgedDailyBatchCandidates(
  accountingEvents: AccountingEventRow[],
  params: { type: string; sourceEntityType: string; sourceEntityId: string },
): string[] {
  const bareKey = sourceKey(params.type, params.sourceEntityType, params.sourceEntityId)
  const candidates = new Set<string>()
  for (const event of accountingEvents) {
    const stripped = stripDailyBatchDigest(event.sourceEntityId)
    if (sourceKey(event.type, event.sourceEntityType, stripped) === bareKey) candidates.add(event.sourceEntityId)
  }
  return [...candidates]
}

/** True when a bare key names more than one journal, so it can prove nothing about any of them. */
function bridgeIsAmbiguous(
  accountingEvents: AccountingEventRow[],
  params: { type: string; sourceEntityType: string; sourceEntityId: string },
): boolean {
  return bridgedDailyBatchCandidates(accountingEvents, params).length > 1
}

/** 'ambiguous' = a same-day split means the bridged match names several journals — see above. */
type EventExistence = 'found' | 'missing' | 'ambiguous'

function accountingEventExistence(
  accountingEvents: AccountingEventRow[],
  params: {
    type: string
    sourceEntityType: string
    sourceEntityId: string
    externalSystem?: string | null
    /** o3d-ecow: match a digest-suffixed event id against this bare key. Legacy derived keys only. */
    digestBridged?: boolean
  },
): EventExistence {
  const bridge = Boolean(params.digestBridged) && DAILY_BATCH_EVENT_TYPES.has(params.type)
  const idOf = (event: AccountingEventRow): string => (
    bridge ? stripDailyBatchDigest(event.sourceEntityId) : event.sourceEntityId
  )
  const exactKey = eventKey(params)
  const found = params.externalSystem
    ? accountingEvents.some((event) => eventKey({ ...event, sourceEntityId: idOf(event) }) === exactKey)
    : accountingEvents.some((event) => (
      sourceKey(event.type, event.sourceEntityType, idOf(event))
        === sourceKey(params.type, params.sourceEntityType, params.sourceEntityId)
    ))
  if (!found) return 'missing'
  // Only a BRIDGED match can be ambiguous: an exact key is the literal id its journal was created
  // under, so it names one journal by construction.
  if (bridge && bridgeIsAmbiguous(accountingEvents, params)) return 'ambiguous'
  return 'found'
}

function hasAccountingEvent(
  accountingEvents: AccountingEventRow[],
  params: {
    type: string
    sourceEntityType: string
    sourceEntityId: string
    externalSystem?: string | null
    digestBridged?: boolean
  },
): boolean {
  return accountingEventExistence(accountingEvents, params) !== 'missing'
}

/**
 * What the evidence for a refund's posting amounts to: `covered` (a durable id, a live connector row, a mirrored event or a staged retry),
 * `held` (nothing covers it, but the producer-side hold recorded a shadow for it - unverified, NOT covered), or `missing`.
 */
export type RefundEvidenceStanding = 'covered' | 'held' | 'missing'

function hasRefundCreditNoteEvidence(rows: AccountingReconciliationRows, refund: SourceRefundRow): RefundEvidenceStanding {
  // Any non-empty connector credit-note id is durable evidence. Sync writers
  // must clear this field if a remote credit note is voided or invalidated.
  if (refund.accountingCreditNoteId?.trim()) return 'covered'
  const syncLog = syncLogEvidence(rows.syncLogs, {
    type: 'CREDIT_NOTE',
    referenceType: 'SalesOrderRefund',
    referenceId: refund.id,
  })
  if (syncLog === 'live') return 'covered'
  if (hasAccountingEvent(rows.accountingEvents, {
    type: 'CREDIT_NOTE',
    sourceEntityType: 'SalesOrderRefund',
    sourceEntityId: refund.id,
  })) return 'covered'
  if (retrySyncTypes(refund.accountingRetrySyncs).has('CREDIT_NOTE')) return 'covered'
  return syncLog === 'shadow' ? 'held' : 'missing'
}

function hasRefundReversalEvidence(rows: AccountingReconciliationRows, refund: SourceRefundRow): RefundEvidenceStanding {
  const retryTypes = retrySyncTypes(refund.accountingRetrySyncs)
  let held = false
  for (const type of REFUND_REVERSAL_TYPES) {
    const syncLog = syncLogEvidence(rows.syncLogs, {
      type,
      referenceType: 'SalesOrderRefund',
      referenceId: refund.id,
    })
    if (syncLog === 'live') return 'covered'
    if (hasAccountingEvent(rows.accountingEvents, {
      type,
      sourceEntityType: 'SalesOrderRefund',
      sourceEntityId: refund.id,
    })) return 'covered'
    if (retryTypes.has(type)) return 'covered'
    if (syncLog === 'shadow') held = true
  }
  return held ? 'held' : 'missing'
}

/** Combine the standings of several refunds on one order: any covered refund covers it, else any held one holds it. */
function bestRefundEvidence(standings: readonly RefundEvidenceStanding[]): RefundEvidenceStanding {
  if (standings.includes('covered')) return 'covered'
  return standings.includes('held') ? 'held' : 'missing'
}

function buildSummary(findings: AccountingReconciliationFinding[]): AccountingReconciliationReport['summary'] {
  return findings.reduce<AccountingReconciliationReport['summary']>(
    (summary, finding) => {
      summary.total += 1
      summary[finding.severity] += 1
      return summary
    },
    { total: 0, warning: 0, critical: 0 },
  )
}

export function reconciliationLookbackDate(days: number, now: Date = new Date()): Date {
  const date = new Date(now)
  date.setUTCDate(date.getUTCDate() - days)
  return date
}

function findingEntity(finding: AccountingReconciliationFinding): { entityType: string | null; entityId: string | null } {
  if (finding.accountingEventId) return { entityType: 'AccountingEvent', entityId: finding.accountingEventId }
  if (finding.syncLogId) return { entityType: 'AccountingSyncLog', entityId: finding.syncLogId }
  if (finding.refundId) return { entityType: 'SalesOrderRefund', entityId: finding.refundId }
  if (finding.shipmentId) return { entityType: 'Shipment', entityId: finding.shipmentId }
  if (finding.orderId) return { entityType: 'SalesOrder', entityId: finding.orderId }
  return { entityType: null, entityId: null }
}

function normalizeFindingStatus(value: unknown): AccountingReconciliationFindingStatus | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toUpperCase()
  return ACCOUNTING_RECONCILIATION_FINDING_STATUSES.includes(normalized as AccountingReconciliationFindingStatus)
    ? normalized as AccountingReconciliationFindingStatus
    : null
}

/** The code an ambiguous same-day split bridge reports under, in both directions. */
export const DAILY_BATCH_SPLIT_BRIDGE_AMBIGUOUS = 'daily_batch_split_bridge_ambiguous'

/**
 * Report — ONCE per bare key — that a legacy digest bridge could not decide anything, because the
 * `<group>-<date>` it is reduced to names several journals.
 *
 * Deduped rather than emitted per row: a split day can carry thousands of staged orders, and a
 * finding per order would say the same unresolvable thing thousands of times and crowd out the rest
 * of the report (findings are capped per run). One finding naming every candidate journal is the
 * whole content.
 */
function addSplitBridgeAmbiguityFinding(
  findings: AccountingReconciliationFinding[],
  reported: Set<string>,
  accountingEvents: AccountingEventRow[],
  params: { type: string; sourceEntityType: string; sourceEntityId: string },
): void {
  const key = sourceKey(params.type, params.sourceEntityType, params.sourceEntityId)
  if (reported.has(key)) return
  reported.add(key)
  const candidates = bridgedDailyBatchCandidates(accountingEvents, params)
  findings.push({
    severity: 'warning',
    code: DAILY_BATCH_SPLIT_BRIDGE_AMBIGUOUS,
    message:
      `${candidates.length} daily batch journals share the legacy key ${params.sourceEntityId}, so whether `
      + 'each one was posted and mirrored cannot be established from rows that carry no batch reference',
    details: {
      type: params.type,
      sourceEntityType: params.sourceEntityType,
      sourceEntityId: params.sourceEntityId,
      candidateSourceEntityIds: candidates,
    },
  })
}

function addExpectedSourceEventFinding(
  findings: AccountingReconciliationFinding[],
  rows: AccountingReconciliationRows,
  reportedAmbiguousBridges: Set<string>,
  params: {
    code: string
    type: string
    sourceEntityType: string
    sourceEntityId: string
    digestBridged?: boolean
    message: string
    orderId?: string
    shipmentId?: string
    refundId?: string
    details: Record<string, unknown>
  },
): void {
  const existence = accountingEventExistence(rows.accountingEvents, params)
  if (existence === 'found') return
  if (existence === 'ambiguous') {
    // A journal DOES exist for this group and date — but the bare key matches several, so this row's
    // own journal may be any of them, including one that is missing. Neither "no event" nor "event
    // found" is true, and the round-1 bridge asserted the second (Codex r2 #3).
    addSplitBridgeAmbiguityFinding(findings, reportedAmbiguousBridges, rows.accountingEvents, params)
    return
  }
  // A SHADOW HAS NO EVENT BY DESIGN (the hold never mirrors one: events feed the ledger evaluators and a shadow is not an IMS ledger fact), so
  // "no mirrored event" is the expected shape of a document whose posting was recorded as a shadow, not a missing mirror. The shadow row is
  // loaded into `rows.syncLogs` precisely so this can be told apart from a posting that was never recorded at all.
  if (rows.syncLogs.some((log) => (
    log.type === params.type
    && log.referenceType === params.sourceEntityType
    && (log.referenceId === params.sourceEntityId || (params.digestBridged === true && log.referenceId.startsWith(`${params.sourceEntityId}-`)))
    && isShadowedObligation({
      status: log.status,
      externalTransactionId: log.externalTransactionId,
      settlementBasis: log.settlementBasis,
      abandonedBeforeRemoteCall: log.abandonedBeforeRemoteCall ?? null,
    })
  ))) return
  findings.push({
    severity: 'warning',
    code: params.code,
    orderId: params.orderId,
    shipmentId: params.shipmentId,
    refundId: params.refundId,
    message: params.message,
    details: {
      type: params.type,
      sourceEntityType: params.sourceEntityType,
      sourceEntityId: params.sourceEntityId,
      ...params.details,
    },
  })
}

type DuplicateCandidateLog = Pick<
  AccountingSyncLogRow,
  'id' | 'connector' | 'type' | 'referenceType' | 'referenceId' | 'externalTransactionId'
>

/**
 * Accumulates the sync logs sharing ONE external reference and decides whether they are a duplicate.
 * Shared by the in-memory pass and the paged collector so both apply one rule.
 *
 * o3d-cvj9: a *_INVOICE_UPDATE sync log posts a REVISION of a document that already exists, and
 * the connector returns the same external id it returned for the create — so a create plus its
 * revisions legitimately share one external reference. Grouping the documents each reference is
 * claimed by, and counting the CREATE rows separately, keeps both real duplicates reportable:
 * one reference spanning two source documents, or one document posted by two create rows.
 *
 * o3d-cvj9 r2: and the FAMILY, because a shared source key is not the same thing as a shared
 * document. `referenceType`/`referenceId` name the source row a sync log was raised from, and one
 * source row can feed more than one kind of external document — so an exemption resting on the
 * source key alone waves through pairings the mirror itself refuses (a sales invoice and a
 * purchase bill are different ledger documents however their source rows are keyed, and
 * `resolveDocumentRevisionExternalIdClaim` will not let one take the other's id). Requiring a
 * single family makes reconciliation exempt EXACTLY what the mirror permits and no more.
 */
class SyncLogReferenceGroup {
  private readonly logIds: string[] = []
  private readonly documents = new Set<string>()
  private readonly families = new Set<string>()
  private creates = 0

  add(log: DuplicateCandidateLog): void {
    this.logIds.push(log.id)
    this.documents.add(`${log.referenceType}\x00${log.referenceId}`)
    // A type outside every revision family is its own family, so it can never be exempted as
    // somebody else's revision — the fallback has to be the TYPE, not a shared "none" bucket.
    this.families.add(accountingDocumentRevisionFamily(log.type) ?? `type\x00${log.type}`)
    if (!isDocumentRevisionAccountingSyncType(log.type)) this.creates += 1
  }

  isDuplicate(): boolean {
    if (this.logIds.length <= 1) return false
    return !(this.documents.size <= 1 && this.families.size <= 1 && this.creates <= 1)
  }

  toReference(reference: string): DuplicateSyncLogReference {
    return { reference, logIds: this.logIds }
  }
}

function isUsableSyncLogReference(log: DuplicateCandidateLog): boolean {
  return Boolean(log.connector.trim() && log.externalTransactionId?.trim())
}

function syncLogReferenceKey(log: DuplicateCandidateLog): string {
  return `${log.connector}|${log.externalTransactionId}`
}

/** The duplicate references among rows already in memory — only complete if the rows are. */
function duplicateSyncLogReferencesOf(logs: DuplicateCandidateLog[]): DuplicateSyncLogReference[] {
  const groups = new Map<string, SyncLogReferenceGroup>()
  for (const log of logs) {
    if (!isUsableSyncLogReference(log)) continue
    const key = syncLogReferenceKey(log)
    const group = groups.get(key) ?? new SyncLogReferenceGroup()
    group.add(log)
    groups.set(key, group)
  }
  return [...groups].filter(([, group]) => group.isDuplicate()).map(([key, group]) => group.toReference(key))
}

function addRowCapFindings(
  findings: AccountingReconciliationFinding[],
  rows: AccountingReconciliationRows,
): void {
  const cappedDatasets: Array<{ dataset: keyof AccountingReconciliationRows; count: number }> = [
    { dataset: 'salesOrders', count: rows.salesOrders.length },
    { dataset: 'shipments', count: rows.shipments.length },
    { dataset: 'refunds', count: rows.refunds.length },
    { dataset: 'syncLogs', count: rows.syncLogs.length },
    { dataset: 'accountingEvents', count: rows.accountingEvents.length },
    // Only when the dataset was actually read — see `revisionClaimLogs`.
    ...(rows.revisionClaimLogs ? [{ dataset: 'revisionClaimLogs' as const, count: rows.revisionClaimLogs.length }] : []),
  ]

  for (const { dataset, count } of cappedDatasets) {
    if (count < MAX_RECONCILIATION_ROWS) continue
    findings.push({
      severity: 'warning',
      code: RECONCILIATION_ROW_CAP_REACHED,
      message: `Accounting reconciliation reached the ${MAX_RECONCILIATION_ROWS} row cap for ${dataset}; report may be incomplete`,
      details: {
        dataset,
        scanned: count,
        limit: MAX_RECONCILIATION_ROWS,
      },
    })
  }
}

export function evaluateAccountingReconciliationRows(
  rows: AccountingReconciliationRows,
): AccountingReconciliationFinding[] {
  const findings: AccountingReconciliationFinding[] = []
  addRowCapFindings(findings, rows)
  const sourceKeys = new Set<string>()
  // o3d-ecow, the REVERSE direction. A legacy row can only offer the bare `<group>-<date>` it derives
  // from its stage stamp, so the digest has to come off the EVENT to meet it. Kept apart from
  // `sourceKeys` because only the derived keys may be matched that loosely — a persisted ref is
  // exact, and stripping a digest off an event to satisfy one would vouch for a different journal.
  const digestBridgedSourceKeys = new Set<string>()
  // Bare keys already reported as an unresolvable same-day split, so the report says it once.
  const reportedAmbiguousBridges = new Set<string>()
  const refundIds = new Set(rows.refunds.map((refund) => refund.id))
  const refundsByOrderId = new Map<string, SourceRefundRow[]>()
  for (const refund of rows.refunds) {
    const existing = refundsByOrderId.get(refund.orderId)
    if (existing) existing.push(refund)
    else refundsByOrderId.set(refund.orderId, [refund])
  }
  const postedShipmentOrderIds = new Set(
    rows.shipments
      .filter((shipment) => shipment.shipmentJournalDate != null)
      .map((shipment) => shipment.orderId),
  )

  for (const order of rows.salesOrders) {
    const label = orderLabel(order)
    const a1SourceEntityId = dailyBatchSourceEntityId('A1', order.revenueDeferredBatchRef, order.revenueDeferredDate)
    if (a1SourceEntityId) {
      const { sourceEntityId, digestBridged } = a1SourceEntityId
      const key = sourceKey('DAILY_BATCH_REVENUE_DEFERRAL', 'DailyBatch', sourceEntityId)
      sourceKeys.add(key)
      if (digestBridged) digestBridgedSourceKeys.add(key)
      addExpectedSourceEventFinding(findings, rows, reportedAmbiguousBridges, {
        code: 'source_order_revenue_deferral_without_event',
        type: 'DAILY_BATCH_REVENUE_DEFERRAL',
        sourceEntityType: 'DailyBatch',
        sourceEntityId,
        digestBridged,
        orderId: order.id,
        message: `Sales order ${label} has A1 revenue deferral but no mirrored accounting event`,
        details: { status: order.status, revenueDeferredDate: order.revenueDeferredDate },
      })
    }

    const a2SourceEntityId = dailyBatchSourceEntityId('A2', order.inventoryAllocatedBatchRef, order.inventoryAllocatedDate)
    if (a2SourceEntityId) {
      const { sourceEntityId, digestBridged } = a2SourceEntityId
      const key = sourceKey('DAILY_BATCH_INVENTORY_ALLOC', 'DailyBatch', sourceEntityId)
      sourceKeys.add(key)
      if (digestBridged) digestBridgedSourceKeys.add(key)
      addExpectedSourceEventFinding(findings, rows, reportedAmbiguousBridges, {
        code: 'source_order_inventory_allocation_without_event',
        type: 'DAILY_BATCH_INVENTORY_ALLOC',
        sourceEntityType: 'DailyBatch',
        sourceEntityId,
        digestBridged,
        orderId: order.id,
        message: `Sales order ${label} has A2 inventory allocation but no mirrored accounting event`,
        details: { status: order.status, inventoryAllocatedDate: order.inventoryAllocatedDate },
      })
      // o3d-gzfm: the stamp above is the LATEST pass only. Every EARLIER pass's batch is asked about
      // too, and its key joins `sourceKeys` — otherwise the reverse check below would report that
      // pass's healthy mirrored event as an orphan.
      for (const earlier of earlierA2PassBatchRefs(order, a2SourceEntityId.sourceEntityId, rows.historicalBatchCutoff ?? null)) {
        sourceKeys.add(sourceKey('DAILY_BATCH_INVENTORY_ALLOC', 'DailyBatch', earlier))
        addExpectedSourceEventFinding(findings, rows, reportedAmbiguousBridges, {
          code: 'source_order_inventory_allocation_without_event',
          type: 'DAILY_BATCH_INVENTORY_ALLOC',
          sourceEntityType: 'DailyBatch',
          sourceEntityId: earlier,
          digestBridged: false,
          orderId: order.id,
          message: `Sales order ${label} has an earlier A2 inventory allocation pass (${earlier}) but no mirrored accounting event`,
          details: { status: order.status, inventoryAllocatedDate: order.inventoryAllocatedDate, batchReferenceId: earlier },
        })
      }
    }

    const orderRefunds = refundsByOrderId.get(order.id) ?? []
    const hasPostedAccountingState = Boolean(a1SourceEntityId || a2SourceEntityId || postedShipmentOrderIds.has(order.id))
    if (order.status === 'CANCELLED' && hasPostedAccountingState && !orderRefunds.some(isRefundAwaitingPayment)) {
      const reversalStanding = bestRefundEvidence(orderRefunds.map((refund) => hasRefundReversalEvidence(rows, refund)))
      if (reversalStanding === 'held') {
        findings.push({
          severity: 'warning',
          code: 'terminal_cancelled_order_reversal_held_shadow',
          orderId: order.id,
          message: `Cancelled sales order ${label} has posted accounting state and its reversal is HELD as a shadow: IMS did not send it, and nothing verifies that the owning writer did`,
          details: {
            status: order.status,
            hasPostedShipment: postedShipmentOrderIds.has(order.id),
            refundIds: orderRefunds.map((refund) => refund.id),
          },
        })
      } else if (reversalStanding === 'missing') {
        findings.push({
          severity: 'critical',
          code: 'terminal_cancelled_order_missing_reversal_evidence',
          orderId: order.id,
          message: `Cancelled sales order ${label} has posted accounting state but no reversal evidence`,
          details: {
            status: order.status,
            revenueDeferredDate: order.revenueDeferredDate,
            inventoryAllocatedDate: order.inventoryAllocatedDate,
            hasPostedShipment: postedShipmentOrderIds.has(order.id),
            refundIds: orderRefunds.map((refund) => refund.id),
          },
        })
      }
    }

    if (order.refundStatus !== 'NONE') {
      for (const refund of orderRefunds) {
        if (isRefundAwaitingPayment(refund)) continue
        const creditNoteStanding = hasRefundCreditNoteEvidence(rows, refund)
        const reversalStanding = hasRefundReversalEvidence(rows, refund)
        if (creditNoteStanding === 'held') {
          findings.push({
            severity: 'warning',
            code: 'terminal_refunded_order_credit_note_held_shadow',
            orderId: order.id,
            refundId: refund.id,
            message: `Refunded sales order ${label} has refund ${refundLabel(refund)} whose credit note is HELD as a shadow: IMS did not send it, and nothing verifies that the owning writer did`,
            details: {
              status: order.status,
              creditNoteNumber: refund.creditNoteNumber,
              totalBase: decimalToNumber(refund.totalBase),
            },
          })
        } else if (creditNoteStanding === 'missing') {
          findings.push({
            severity: 'critical',
            code: 'terminal_refunded_order_missing_credit_note_evidence',
            orderId: order.id,
            refundId: refund.id,
            message: `Refunded sales order ${label} has refund ${refundLabel(refund)} but no credit-note evidence`,
            details: {
              status: order.status,
              creditNoteNumber: refund.creditNoteNumber,
              accountingCreditNoteId: refund.accountingCreditNoteId,
              totalBase: decimalToNumber(refund.totalBase),
            },
          })
        }

        // Zero-total refunds post no COGS/unearned-revenue reversal; only
        // positive-value refunds require reversal evidence. scjz.70/.71: a fully-shipped
        // chargeback stages none (credit note only) so it is exempt; a partial/deferred
        // chargeback that staged an UNEARNED_REV_REVERSAL still owes that evidence.
        // reversalStaged is a DURABLE per-refund flag set at staging time
        // (accountingRetrySyncs is cleared once syncs queue, so it can't carry this).
        const chargebackExemptReversal = Boolean(refund.chargeback) && !refund.reversalStaged
        if (postedShipmentOrderIds.has(order.id) && decimalToNumber(refund.totalBase) > 0 && reversalStanding === 'held' && !chargebackExemptReversal) {
          findings.push({
            severity: 'warning',
            code: 'terminal_refunded_order_reversal_held_shadow',
            orderId: order.id,
            refundId: refund.id,
            message: `Refunded sales order ${label} has refund ${refundLabel(refund)} whose reversal is HELD as a shadow: IMS did not send it, and nothing verifies that the owning writer did`,
            details: {
              status: order.status,
              creditNoteNumber: refund.creditNoteNumber,
              totalBase: decimalToNumber(refund.totalBase),
              hasPostedShipment: true,
            },
          })
        }
        if (postedShipmentOrderIds.has(order.id) && decimalToNumber(refund.totalBase) > 0 && reversalStanding === 'missing' && !chargebackExemptReversal) {
          findings.push({
            severity: 'critical',
            code: 'terminal_refunded_order_missing_reversal_evidence',
            orderId: order.id,
            refundId: refund.id,
            message: `Refunded sales order ${label} has refund ${refundLabel(refund)} but no reversal evidence`,
            details: {
              status: order.status,
              creditNoteNumber: refund.creditNoteNumber,
              totalBase: decimalToNumber(refund.totalBase),
              hasPostedShipment: true,
            },
          })
        }
      }
    }
  }

  for (const shipment of rows.shipments) {
    const groupB = dailyBatchSourceEntityId('B', shipment.shipmentJournalBatchRef, shipment.shipmentJournalDate)
    if (!groupB) continue
    const { sourceEntityId, digestBridged } = groupB
    const key = sourceKey('DAILY_BATCH_GROUP_B', 'DailyBatch', sourceEntityId)
    sourceKeys.add(key)
    if (digestBridged) digestBridgedSourceKeys.add(key)
    addExpectedSourceEventFinding(findings, rows, reportedAmbiguousBridges, {
      code: 'source_shipment_without_event',
      type: 'DAILY_BATCH_GROUP_B',
      sourceEntityType: 'DailyBatch',
      sourceEntityId,
      digestBridged,
      orderId: shipment.orderId,
      shipmentId: shipment.id,
      message: `Shipment ${shipment.id} has Group B posting state but no mirrored accounting event`,
      details: { shipmentJournalDate: shipment.shipmentJournalDate },
    })
  }

  for (const refund of rows.refunds) {
    const expectedRefundTypes = new Set([
      ...rows.syncLogs
        .filter((log) => log.referenceType === 'SalesOrderRefund' && log.referenceId === refund.id && REFUND_REVERSAL_TYPES.has(log.type))
        .map((log) => log.type),
      ...[...retrySyncTypes(refund.accountingRetrySyncs)].filter((type) => REFUND_REVERSAL_TYPES.has(type)),
    ])

    for (const type of expectedRefundTypes) {
      sourceKeys.add(sourceKey(type, 'SalesOrderRefund', refund.id))
      addExpectedSourceEventFinding(findings, rows, reportedAmbiguousBridges, {
        code: 'source_refund_without_event',
        type,
        sourceEntityType: 'SalesOrderRefund',
        sourceEntityId: refund.id,
        orderId: refund.orderId,
        refundId: refund.id,
        message: `Refund ${refundLabel(refund)} has ${type} sync evidence but no mirrored accounting event`,
        details: { creditNoteNumber: refund.creditNoteNumber },
      })
    }
  }

  for (const log of rows.syncLogs) {
    if (log.type === 'COGS_REVERSAL' && (log.referenceType === 'Shipment' || log.referenceType === 'ReturnCaseReceipt' || log.referenceType === 'ReturnCaseReceiptReversal')) {
      sourceKeys.add(sourceKey(log.type, log.referenceType, log.referenceId))
    }
  }
  // o3d-bnp6: `old_sync_log_without_mirrored_event` is no longer worked out here from the two pages.
  // It is asked of the database; see addUnmirroredSyncLogFindings and collectUnmirroredSyncLogs.
  addUnmirroredSyncLogFindings(findings, rows)

  for (const event of rows.accountingEvents) {
    const postStanding = mirroredPostStanding({ status: event.status, postBasis: event.postBasis ?? null })
    if (postStanding !== 'NOT_POSTED' && !event.externalId?.trim()) {
      findings.push({
        severity: 'critical',
        code: 'posted_event_without_external_id',
        accountingEventId: event.id,
        message: `Posted accounting event ${event.id} has no external ID`
          // o3d-1e7sl (D6): SAY WHOSE POST IT IS. "Posted" on a mirror an operator's typed id made POSTED, or
          // one whose basis nobody recorded, is not the connector's answer.
          + (postStanding === 'ASSERTED'
            ? ' (it was marked POSTED on an operator\'s assertion, not verified against the ledger)'
            : postStanding === 'UNRECORDED'
              ? ' (how it came to be POSTED was never recorded)'
              : ''),
        details: {
          type: event.type,
          sourceEntityType: event.sourceEntityType,
          sourceEntityId: event.sourceEntityId,
          externalSystem: event.externalSystem,
          postStanding,
        },
      })
    }

    if (!SOURCE_TRACKED_EVENT_TYPES.has(event.type)) continue
    // The Allocated Inventory opening journal is raised by an operator command, not stamped on any order: it has no source order state by design.
    if (event.type === 'DAILY_BATCH_INVENTORY_ALLOC' && isAllocatedOpeningReference(event.sourceEntityId)) continue
    const key = sourceKey(event.type, event.sourceEntityType, event.sourceEntityId)
    // o3d-ecow: ...or a legacy bare key that this digest-suffixed id is the Xero spelling of.
    const bridgedKey = DAILY_BATCH_EVENT_TYPES.has(event.type) && event.sourceEntityType === 'DailyBatch'
      ? sourceKey(event.type, event.sourceEntityType, stripDailyBatchDigest(event.sourceEntityId))
      : null
    const isKnownRefund = event.sourceEntityType === 'SalesOrderRefund' && refundIds.has(event.sourceEntityId)
    // ...but a bare key that names SEVERAL journals vouches for none of them (r2 #3). Rescuing this
    // event on it would let a surviving split's source rows account for a duplicate or orphaned one,
    // so an ambiguous bridge reports what it cannot decide instead of quietly deciding it.
    const bareParams = {
      type: event.type,
      sourceEntityType: event.sourceEntityType,
      sourceEntityId: stripDailyBatchDigest(event.sourceEntityId),
    }
    const bridgeOffered = bridgedKey !== null && digestBridgedSourceKeys.has(bridgedKey)
    const bridgeAmbiguous = bridgeOffered && bridgeIsAmbiguous(rows.accountingEvents, bareParams)
    const bridgeRescues = bridgeOffered && !bridgeAmbiguous
    if (bridgeAmbiguous && !sourceKeys.has(key)) {
      addSplitBridgeAmbiguityFinding(findings, reportedAmbiguousBridges, rows.accountingEvents, bareParams)
      continue
    }
    if (!sourceKeys.has(key) && !bridgeRescues && !isKnownRefund) {
      findings.push({
        severity: 'warning',
        code: 'event_without_source',
        accountingEventId: event.id,
        message: `Accounting event ${event.id} has no matching source state`,
        details: {
          type: event.type,
          sourceEntityType: event.sourceEntityType,
          sourceEntityId: event.sourceEntityId,
          externalSystem: event.externalSystem,
        },
      })
    }
  }

  const eventReferences = new Map<string, string[]>()
  for (const event of rows.accountingEvents) {
    if (!event.externalSystem?.trim() || !event.externalId?.trim()) continue
    const key = `${event.externalSystem}|${event.externalId}`
    eventReferences.set(key, [...(eventReferences.get(key) ?? []), event.id])
  }
  // o3d-cvj9: a *_INVOICE_UPDATE sync log posts a REVISION of a document that already exists, and
  // the connector returns the same external id it returned for the create — so a create plus its
  // revisions legitimately share one external reference. Grouping the documents each reference is
  // claimed by, and counting the CREATE rows separately, keeps both real duplicates reportable:
  // one reference spanning two source documents, or one document posted by two create rows.
  //
  // o3d-cvj9 r2: and the FAMILY, because a shared source key is not the same thing as a shared
  // document. `referenceType`/`referenceId` name the source row a sync log was raised from, and one
  // source row can feed more than one kind of external document — so an exemption resting on the
  // source key alone waves through pairings the mirror itself refuses (a sales invoice and a
  // purchase bill are different ledger documents however their source rows are keyed, and
  // `resolveDocumentRevisionExternalIdClaim` will not let one take the other's id). Requiring a
  // single family makes reconciliation exempt EXACTLY what the mirror permits and no more.
  const duplicateSyncLogReferences: DuplicateSyncLogReference[] = rows.duplicateSyncLogReferences
    ?? duplicateSyncLogReferencesOf(rows.syncLogs)

  for (const [reference, eventIds] of eventReferences) {
    if (eventIds.length <= 1) continue
    findings.push({
      severity: 'critical',
      code: 'duplicate_external_reference',
      message: `External accounting reference ${reference} appears on ${eventIds.length} accounting events`,
      details: {
        externalReference: reference,
        accountingEventIds: eventIds,
        syncLogIds: [],
      },
    })
  }

  for (const { reference, logIds } of duplicateSyncLogReferences) {
    findings.push({
      severity: 'critical',
      code: 'duplicate_external_reference',
      message: `External accounting reference ${reference} appears on ${logIds.length} sync logs`,
      details: {
        externalReference: reference,
        accountingEventIds: [],
        syncLogIds: logIds,
      },
    })
  }

  addAssumedRevisionOrderFindings(findings, rows)
  addUnclassifiedVoidMirrorFindings(findings, rows)

  return findings
}

/**
 * o3d-bnp6 (P1) — `old_sync_log_without_mirrored_event`, FROM A QUESTION RATHER THAN A PAGE.
 *
 * WHAT WAS WRONG, and it is o3d-11rf r4's defect one check over. This loop used to walk `rows.syncLogs`
 * and look each row up in `rows.accountingEvents`. Both are 10,000-row pages taken BEFORE the
 * question: the sync-log page is `createdAt DESC`, and it reads PENDING/PROCESSING rows at ANY age
 * precisely so that work owed from before the lookback is still checked — so on a busy tenant those
 * old rows were the first to fall off, and the check named for OLD rows discarded them first. The
 * event page failed the other way: a row whose mirrored event had fallen off THAT page (a POSTED
 * event from before the lookback, or one of more than 10,000 recent events) was reported as having
 * no event at all. Measured on a scratch database before the fix: with 10,001 mirrored recent rows
 * and one 200-day-old PENDING row, the old code reported a recent row that HAS its event and did not
 * report the old one. `reconciliation_row_cap_reached` said "syncLogs" and named neither.
 *
 * WHAT IT DOES NOW. `collectUnmirroredSyncLogs` asks PostgreSQL for the rows over both whole tables,
 * filters first, and bounds afterwards, oldest first. Nothing here re-applies the rule to what comes
 * back — a second filter would hide a predicate that had widened in the statement — so the rule is
 * proved where it lives, in tests/db/reconciliation-unmirrored-sync-logs.test.ts.
 *
 * ABSENT MEANS NOT READ. A fixture or caller that does not supply the dataset gets no finding for
 * this check, never one worked out from the pages.
 */
function addUnmirroredSyncLogFindings(
  findings: AccountingReconciliationFinding[],
  rows: AccountingReconciliationRows,
): void {
  const unmirrored = rows.unmirroredSyncLogs
  if (!unmirrored) return

  for (const log of unmirrored.rows) {
    findings.push({
      severity: 'warning',
      code: 'old_sync_log_without_mirrored_event',
      syncLogId: log.syncLogId,
      message: `Accounting sync log ${log.syncLogId} has no mirrored accounting event`,
      details: {
        connector: log.connector,
        type: log.type,
        status: log.status,
        referenceType: log.referenceType,
        referenceId: log.referenceId,
      },
    })
  }

  // THE BOUND, SAID OUT LOUD, with the exact count the same statement took. The copy that no
  // findings page can drop is the one `reconciliationTruncations` lifts onto the run.
  if (unmirrored.total > unmirrored.rows.length) {
    findings.push({
      severity: 'warning',
      code: UNMIRRORED_SYNC_LOGS_TRUNCATED,
      message:
        `${unmirrored.total} accounting sync logs have no mirrored accounting event; only the oldest `
        + `${unmirrored.rows.length} are listed. The rest are not in this report`,
      details: {
        reported: unmirrored.rows.length,
        total: unmirrored.total,
        limit: MAX_UNMIRRORED_SYNC_LOGS,
      },
    })
  }
}

/**
 * o3d-cvj9 r7 (Codex r7, HIGH) — THE OPERATOR SURFACE FOR AN IDENTIFIER THAT MOVED ON A GUESS.
 *
 * Rounds 3-6 made the live mirror's assumption honest: the verdict carries the basis it was reached
 * on and whether that basis established the order, and an assumed handover records both. r6 then
 * named the gap it had left — the assumption lives in an audit row's metadata, and NOTHING LISTS
 * THE DOCUMENTS WHOSE IDENTIFIER MOVED ON ONE. This closes that, because a guess about which row
 * describes a real accounting document is only defensible if a person can go and check it.
 *
 * The finding is a WARNING, not a critical. Nothing here is known to be broken: the handover may
 * well be right, and in the common shape of both assuming rules it is (see the `acceptAssumedOrder`
 * block in the mirror). What is true is that it was not verified against the external system, and
 * only a person with access to that system can verify it. `posted_event_without_external_id` next
 * to it is the critical, because a posted row with no document id IS a defect.
 *
 * One finding per handover, keyed to the row that now HOLDS the identifier — the row a reader is
 * being asked to confirm describes the document — with the row that released it, the document id and
 * the basis alongside, so the check can be made without opening the audit table.
 */
/**
 * o3d-11rf r3 (Codex r2, HIGH) — THE OPERATOR SURFACE FOR A VOID MIRROR NOBODY CAN CLASSIFY.
 *
 * WHAT THIS IS THE OTHER HALF OF. `voidBasis` records WHY a mirrored event is VOID so a new live
 * attempt may take back a void that retired an ATTEMPT while never taking back one that retired the
 * DOCUMENT. NULL means no writer said which, and NULL is never revived — the only safe reading, and
 * the reason the column could be added with no default.
 *
 * WHAT NOTHING REACHES. The column's migration (20260912090000_accounting_event_void_basis) is
 * structure only: NO migration classifies the voids that existed before it, by the standing decision
 * not to make retrospective data fixes. So a void written before the column existed, a void written
 * by a predecessor binary still serving across that deploy, and a row an administrator wrote by hand
 * all stay NULL for ever. If a LIVE sync row is still working on that document, that pairing is the
 * exact o3d-11rf defect, frozen: a PENDING row that will never post, against a mirror that will
 * never be revived. Silently leaving those broken is what this exists to refuse.
 *
 * IT IS THE PAIRING THAT IS REPORTED, NOT THE NULL. Almost every VOID row in a mature database is a
 * legitimate cancellation from before the column existed, and reporting all of them would bury the
 * handful that matter in thousands that do not — the failure mode `document_claim_moved_on_assumed_order`
 * next door already names ("a finding that can never stop appearing stops being read at all"). So
 * the condition is a VOID-with-no-basis event that a sync row OF ITS OWN still contradicts by being
 * live and unposted. Nothing to do means nothing reported.
 *
 * AND "OF ITS OWN" IS LOAD-BEARING (o3d-11rf r9, Codex r9 HIGH). It used to read "in the SAME SCOPE",
 * and the query matched that: four columns naming a DOCUMENT. A document has many attempts and each
 * derives its own mirror key, so a settled attempt's VOID event was reported against a healthy live
 * attempt that had a healthy PENDING mirror of its own. Those findings were FALSE — the named live
 * row was never blocked by the named event — and they stop being emitted. The pairing is now the
 * mirror key itself; see `collectVoidMirrorContradictions`.
 *
 * UNPOSTED, and that clause is load-bearing. A row carrying an `externalTransactionId` describes a
 * document that EXISTS (o3d-ju8t), so it is not work owed and reviving its mirror is not the remedy;
 * it is a different disagreement, and `posted_event_without_external_id` and the duplicate-reference
 * findings are where that surfaces. Only PENDING/PROCESSING with no document id is work that will
 * never be done.
 *
 * A WARNING, NOT A CRITICAL, for the same reason the assumed-order finding is one: nothing here is
 * KNOWN to be wrong. The remedy is an operator judgement this report cannot make — re-settle the
 * live row, or confirm the document was retired with its order — and both ids are in the finding so
 * it can be made without opening the audit tables.
 */
function addUnclassifiedVoidMirrorFindings(
  findings: AccountingReconciliationFinding[],
  rows: AccountingReconciliationRows,
): void {
  const contradictions = rows.voidMirrorContradictions
  // Absent is "not read", not "none found" — see the field's own note. Reporting nothing is right;
  // reporting a clean bill would be a lie about a check that never ran.
  if (!contradictions) return

  for (const row of contradictions.rows) {
    findings.push({
      severity: 'warning',
      code: 'void_mirror_basis_unknown_with_live_sync_row',
      accountingEventId: row.accountingEventId,
      message:
        `Mirrored accounting event ${row.accountingEventId} is VOID for a reason no writer recorded, while `
        + `${row.syncLogIds.length} live sync row(s) whose mirror IT IS are still working. It cannot be `
        + 'revived automatically, so that work will never post until someone decides which is right',
      details: {
        connector: row.connector,
        syncType: row.syncType,
        referenceType: row.referenceType,
        referenceId: row.referenceId,
        // Both sides by id, so the judgement can be made without opening the audit tables.
        syncLogIds: row.syncLogIds,
        syncLogStatuses: row.syncLogStatuses,
        idempotencyKey: row.idempotencyKey,
      },
    })
  }

  // THE BOUND, SAID OUT LOUD. `total` is counted by the statement that produced the page, over the
  // same snapshot, so this is not "there may be more" — it is HOW MANY more.
  //
  // r5: THIS ROW IS NO LONGER THE ONLY WITNESS, AND MUST NOT BE. r3 claimed that a short list with
  // no such finding beside it proves the list is COMPLETE. That was false at the one boundary it was
  // written for: the loop above appends up to MAX_VOID_MIRROR_CONTRADICTIONS findings and this is one
  // more, so on a run that truncates it is the 501st row of a 500-row page — the row saying "this
  // list is short" dropped for being one row too many. It is still emitted, because next to the rows
  // it describes is where it reads best; but the load-bearing copy is now lifted onto the RUN by
  // `reconciliationTruncations`, which no findings page can drop. See
  // RECONCILIATION_TRUNCATION_FINDING_CODES.
  if (contradictions.total > contradictions.rows.length) {
    findings.push({
      severity: 'warning',
      code: VOID_MIRROR_CONTRADICTIONS_TRUNCATED,
      message:
        `${contradictions.total} unclassified VOID mirrors have live sync rows still working on the same `
        + `document; only the first ${contradictions.rows.length} are listed. The rest are not in this `
        + 'report — at this scale it is whatever voided them without recording why that needs a decision, '
        + 'not the documents one by one',
      details: {
        reported: contradictions.rows.length,
        total: contradictions.total,
        limit: MAX_VOID_MIRROR_CONTRADICTIONS,
      },
    })
  }
}

function addAssumedRevisionOrderFindings(
  findings: AccountingReconciliationFinding[],
  rows: AccountingReconciliationRows,
): void {
  for (const log of rows.revisionClaimLogs ?? []) {
    // The dataset is selected on this action, but it is asserted rather than assumed: the row shape
    // is shared with every other accounting event log, and a caller that widened the query must not
    // silently start reporting established handovers as guesses.
    if (log.action !== ASSUMED_REVISION_ORDER_TAKEOVER_ACTION) continue
    const metadata = (log.metadata ?? {}) as {
      connector?: unknown
      externalId?: unknown
      supersededByEventId?: unknown
      orderingBasis?: unknown
      syncType?: unknown
      referenceType?: unknown
      referenceId?: unknown
    }
    const holdingEventId = typeof metadata.supersededByEventId === 'string' ? metadata.supersededByEventId : null
    const externalId = typeof metadata.externalId === 'string' ? metadata.externalId : null
    findings.push({
      severity: 'warning',
      code: 'document_claim_moved_on_assumed_order',
      // Keyed to the taker when the trail names one; otherwise to the row that released the claim,
      // so a malformed entry is still traceable to a document rather than dropped.
      accountingEventId: holdingEventId ?? log.accountingEventId,
      message: `External accounting document ${externalId ?? '(unknown)'} was reassigned to a later `
        + 'revision on an assumed order; confirm which revision the document actually reflects',
      details: {
        connector: typeof metadata.connector === 'string' ? metadata.connector : null,
        externalId,
        orderingBasis: typeof metadata.orderingBasis === 'string' ? metadata.orderingBasis : null,
        // Both sides by name: `releasedByEventId` no longer holds the id, `holdingEventId` does.
        releasedByEventId: log.accountingEventId,
        holdingEventId,
        syncType: typeof metadata.syncType === 'string' ? metadata.syncType : null,
        referenceType: typeof metadata.referenceType === 'string' ? metadata.referenceType : null,
        referenceId: typeof metadata.referenceId === 'string' ? metadata.referenceId : null,
        movedAt: log.createdAt instanceof Date ? log.createdAt.toISOString() : log.createdAt,
      },
    })
  }
}

/**
 * o3d-11rf r4 (Codex r4, HIGH) — THE CAP APPLIED BEFORE THE QUESTION, AND THE FIX FOR IT.
 *
 * WHAT WAS WRONG. Round 3 paired unclassified VOID mirrors against live sync rows IN MEMORY, over the
 * two general pages the report already had. Both pages are `ORDER BY <date> DESC LIMIT 10,000`: a
 * bound imposed on a broad load, with the filter that decides relevance applied AFTERWARDS. The event
 * page is every non-POSTED event, which on a mature install is dominated by pre-column cancellation
 * VOIDs — and those compete for the same 10,000 slots as the rows this check exists to find.
 *
 * That is not a rounding error, it is an inversion. The victims this warning was built for are BY
 * DEFINITION old: a void written before `voidBasis` existed, or by a predecessor binary serving across
 * that migration, or a row an administrator wrote by hand. The older a victim is,
 * the further down a `businessDate DESC` page it sits, and the more likely it is dropped BEFORE the
 * pairing that would have named it. The mechanism built to surface abandoned rows preferentially
 * discarded the most abandoned ones — and did so silently, because the generic
 * `reconciliation_row_cap_reached` warning names a dataset, not a stranded document.
 *
 * WHAT THIS DOES INSTEAD. It asks the database the actual question. The join IS the filter: live
 * unposted sync rows against NULL-basis VOID events on the identity the mirror uses, so what comes
 * back is contradictions rather than a page in which contradictions might be found. There is no date
 * bound at all — the whole point of the finding is that its subjects are older than any lookback —
 * and only THEN is a bound applied, to a set that is already nothing but answers.
 *
 * THE SCOPE, and it is the mirror's own: a sync log's (connector, type, referenceType, referenceId)
 * is an event's (externalSystem, type, sourceEntityType, sourceEntityId). `connector` is NOT NULL and
 * `externalSystem` is nullable, and SQL equality never matches a NULL — which is the same answer the
 * in-memory pairing gave (it keyed a null `externalSystem` as the empty string, which no connector
 * equals), reached by the language's own rule rather than by a sentinel.
 *
 * ================================================================================================
 * o3d-11rf r9 (Codex r9, HIGH) — AND THE SCOPE IS NOT THE IDENTITY. THIS IS THE FIX FOR THAT.
 * ================================================================================================
 *
 * WHAT WAS WRONG. Those four columns were the WHOLE join. They name a DOCUMENT; they do not name a
 * MIRROR. One document has many attempts — a FAILED row and its live replacement, a revision and the
 * revision after it — and each attempt derives its OWN `idempotencyKey`, which is the thing an
 * `accounting_events` row actually is. So a VOID event belonging to attempt A was paired with a
 * PENDING attempt B purely for sharing a document, and the report told an operator that B's work
 * will never post when B's own mirror was sitting there PENDING and perfectly healthy. A false
 * warning, with the wrong pair of ids on it, on precisely the surface built to be believed.
 *
 * OWNERSHIP IS `mirroredAccountingEventIdempotencyKeys`, AND NOTHING WEAKER. That function is the
 * one definition of "which event is THIS row's mirror", and the join now asks it rather than
 * approximating it. For a row it yields, in this order:
 *
 *   • the PAYLOAD key `accounting-sync:<connector>:<type>:<payload._idempotencyKey>` when the payload
 *     carries a non-blank STRING `_idempotencyKey` — and then that is the ONLY key, because the
 *     primary and the legacy derivation both stop there. Shared BY CONSTRUCTION across every attempt
 *     that was handed the same token, which is exactly what makes attempts converge on one mirror.
 *   • otherwise the ROW key `accounting-sync-log:<connector>:<syncLogId>` (the primary) and, when the
 *     payload carries a non-blank string `date`, the LEGACY key
 *     `accounting-sync:<connector>:<type>:<referenceType>:<referenceId>:<date>` beside it — the form
 *     that predates the sync-log id and is shared by every attempt made on the same day.
 *
 * So a row has TWO keys, or ONE, or NONE: none when its type is not mirrored at all (nothing is
 * mirrored, so nothing can be owned), which is why the live set is narrowed by
 * MIRRORED_ACCOUNTING_SYNC_TYPES before a key is built.
 *
 * THE PARTS ARE NORMALISED THE WAY `buildAccountingEventIdempotencyKey` NORMALISES THEM — lowercased,
 * every run of characters outside `[a-z0-9._:-]` collapsed to one `-`, leading and trailing `-`
 * stripped, then joined on `:`. LOWERCASED means JavaScript `toLowerCase()` and not PostgreSQL
 * `lower()`, which under the COLLATION_PIN this statement carries folds ASCII and nothing else on
 * every installation rather than only on this estate's (o3d-11rf r12) — see
 * ASCII_FOLD_EXCEPTIONS, which is the whole of o3d-11rf r11 and names the only two characters where
 * the two can still differ once the collapse has run. NON-BLANK, in every one of those sentences, is JavaScript `trim()`'s
 * sense of it and not `btrim`'s — see ECMASCRIPT_BLANK_PATTERN, which is the whole of o3d-11rf r10.
 * The one deliberate divergence: TypeScript THROWS when a part
 * normalises to blank, and this yields NO KEY instead (the `nullif(..., '')` makes the concatenation
 * NULL and the key drops out). That direction is the safe one — a row whose key cannot be built owns
 * nothing and is not reported — and it keeps a malformed row from taking down the reconciliation
 * cron. `reconciliation-void-mirror-contradictions.test.ts` pins both halves of that against the
 * TypeScript function itself, so the two derivations cannot drift apart unnoticed.
 *
 * THE FOUR SCOPE COLUMNS ARE KEPT ALONGSIDE the key, not replaced by it. The payload-key form does
 * not carry `referenceType`/`referenceId`, so two different documents handed the same token would
 * match on key alone; and the null-`externalSystem` exclusion described above is a property of the
 * scope join. Ownership NARROWS the pairing; it does not license widening it.
 *
 * WHY BOTH SIDES ARE AGGREGATED HERE and not grouped by the caller: the finding is one per VOID
 * event naming every live row it blocks, so the grouping is part of the question. Pulling pairs back
 * and grouping them in TypeScript would put a bound on PAIRS, and a document with many attempts could
 * then push a different document out of the page — the same defect wearing a different hat.
 *
 * THE COUNT IS FROM THE SAME STATEMENT. `count(*) OVER ()` is computed over the whole grouped set
 * before `LIMIT` takes a page of it, so the total is exact and is a fact about the SAME SNAPSHOT the
 * page came from. A second `COUNT` query would be a different snapshot and could disagree with the
 * page it describes.
 *
 * PLANNING. The statement now drives from the LIVE side, which is the small one: PENDING/PROCESSING
 * mirrored rows holding no document id are the working queue, whereas the VOID events are the whole
 * history of the table. Each live row then probes `accounting_events` by `idempotencyKey`, which is
 * UNIQUE, so the per-row lookup is an index hit rather than a scan. No partial index is added: this
 * runs once per reconciliation cron, and an index carrying a predicate Prisma's schema cannot express
 * would have to live in the drift allowlist for the life of the table.
 */
async function collectVoidMirrorContradictions(
  client: AccountingReconciliationClient,
): Promise<VoidMirrorContradictions> {
  const rows = (await client.$queryRaw`
    WITH live AS (
      SELECT
        l."id",
        l."connector",
        l."type"::text   AS "type",
        l."referenceType",
        l."referenceId",
        l."status"::text AS "status",
        -- EVERY key mirroredAccountingEventIdempotencyKeys would derive for this row, in its order:
        -- the payload key alone, or the row key with the legacy date key beside it. A part that
        -- normalises to blank makes its whole key NULL (concatenation with NULL is NULL) and the key
        -- drops out here, where TypeScript would have thrown.
        ARRAY(
          SELECT k
          FROM unnest(ARRAY[
            CASE WHEN raw."payloadKey" IS NOT NULL
                 THEN 'accounting-sync:' || n."connector" || ':' || n."type" || ':' || n."payloadKey" END,
            CASE WHEN raw."payloadKey" IS NULL
                 THEN 'accounting-sync-log:' || n."connector" || ':' || n."syncLogId" END,
            CASE WHEN raw."payloadKey" IS NULL AND raw."payloadDate" IS NOT NULL
                 THEN 'accounting-sync:' || n."connector" || ':' || n."type" || ':' || n."referenceType"
                      || ':' || n."referenceId" || ':' || n."payloadDate" END
          ]) AS k
          WHERE k IS NOT NULL
        ) AS "mirrorKeys"
      FROM "accounting_sync_logs" l
      -- The payload fields AS stringValue reads them: a JSON string, and non-blank. A number, a null,
      -- a missing field, or a payload that is not an object at all is no value -- which is what
      -- normalizePayload does by returning an empty record for anything that is not a record.
      --
      -- NON-BLANK IS JAVASCRIPT trim(), NOT btrim(). See ECMASCRIPT_BLANK_PATTERN: btrim(text)
      -- strips ordinary spaces only, so a token of a single TAB read as PRESENT here and ABSENT in
      -- stringValue, and the two derivations branched apart. The RAW value is what is carried
      -- forward, exactly as stringValue returns the value it was given rather than a trimmed copy.
      CROSS JOIN LATERAL (
        SELECT
          CASE WHEN jsonb_typeof(l."payload" -> '_idempotencyKey') = 'string'
                AND l."payload" ->> '_idempotencyKey' !~ ${ECMASCRIPT_BLANK_PATTERN}
               THEN l."payload" ->> '_idempotencyKey' END AS "payloadKey",
          CASE WHEN jsonb_typeof(l."payload" -> 'date') = 'string'
                AND l."payload" ->> 'date' !~ ${ECMASCRIPT_BLANK_PATTERN}
               THEN l."payload" ->> 'date' END AS "payloadDate"
      ) raw
      -- buildAccountingEventIdempotencyKey's per-part normalisation, applied once per part and named
      -- rather than repeated at each use. The two ARRAY literals below are positionally paired.
      CROSS JOIN LATERAL (
        SELECT parts[1] AS "connector", parts[2] AS "type", parts[3] AS "referenceType",
               parts[4] AS "referenceId", parts[5] AS "syncLogId",
               parts[6] AS "payloadKey", parts[7] AS "payloadDate"
        FROM (
          SELECT array_agg(
                   nullif(regexp_replace(regexp_replace(folded.value COLLATE "C", '[^a-z0-9._:-]+', '-', 'g'), '^-+|-+$', '', 'g'), '')
                   ORDER BY part.ord
                 ) AS parts
          FROM unnest(ARRAY[
            l."connector", l."type"::text, l."referenceType", l."referenceId", l."id",
            raw."payloadKey", raw."payloadDate"
          ]) WITH ORDINALITY AS part(value, ord)
          -- LOWERCASED THE WAY JavaScript toLowerCase() LOWERCASES, not the way this database's
          -- locale lowercases. See COLLATION_PIN and ASCII_FOLD_EXCEPTIONS: the pin makes lower()
          -- the ASCII fold on EVERY database rather than only on this estate's, and the two
          -- characters whose difference can outlive the collapse below are substituted first.
          -- A NULL part stays NULL through both, which is what makes an unbuildable key drop out.
          --
          -- THE PIN IS ON THE ARGUMENT, INSIDE THE CALL. A COLLATE outside the closing paren of
          -- lower() labels the RESULT and folds with the database's locale anyway; measured on a
          -- tr-TR database, that spelling still returns dotless U+0131 for an ordinary ASCII I.
          CROSS JOIN LATERAL (
            SELECT lower(replace(replace(part.value,
                     ${ASCII_FOLD_EXCEPTIONS[0][0]}, ${ASCII_FOLD_EXCEPTIONS[0][1]}),
                     ${ASCII_FOLD_EXCEPTIONS[1][0]}, ${ASCII_FOLD_EXCEPTIONS[1][1]}) COLLATE "C") AS value
          ) folded
        ) normalized
      ) n
      WHERE l."status"::text = ANY(${[...MIRROR_CONTRADICTING_SYNC_STATUSES]}::text[])
        -- A type that is not mirrored has no mirror to own, so it can contradict nothing.
        AND l."type"::text = ANY(${[...MIRRORED_ACCOUNTING_SYNC_TYPES]}::text[])
        -- "Holds no document id", and blank means what trim() means here too: every TypeScript
        -- reader of this column asks externalTransactionId?.trim(), so a tab-only id was work owed
        -- everywhere except in this one statement, which read it as a document that exists and
        -- dropped the row out of the live set.
        -- COLLATE "C" for the reason COLLATION_PIN gives: this operand is a COLUMN, so unlike the two
        -- jsonb extractions above it carries whatever collation that column was declared with, and a
        -- nondeterministic one makes the match operator throw rather than answer.
        AND (l."externalTransactionId" IS NULL OR l."externalTransactionId" COLLATE "C" ~ ${ECMASCRIPT_BLANK_PATTERN})
    ),
    contradiction AS (
      SELECT
        e."id"               AS "accountingEventId",
        e."externalSystem"   AS "connector",
        e."type"             AS "syncType",
        e."sourceEntityType" AS "referenceType",
        e."sourceEntityId"   AS "referenceId",
        e."idempotencyKey"   AS "idempotencyKey",
        array_agg(l."id" ORDER BY l."id")    AS "syncLogIds",
        array_agg(DISTINCT l."status" ORDER BY l."status") AS "syncLogStatuses"
      FROM "accounting_events" e
      JOIN live l
        ON l."connector"     = e."externalSystem"
       AND l."type"          = e."type"
       AND l."referenceType" = e."sourceEntityType"
       AND l."referenceId"   = e."sourceEntityId"
       -- OWNERSHIP, and it is the clause the four above cannot stand in for: this row's own mirror
       -- is this event, not merely some event about the same document.
       AND e."idempotencyKey" = ANY(l."mirrorKeys")
      WHERE e."status" = 'VOID'
        AND e."voidBasis" IS NULL
      GROUP BY
        e."id", e."externalSystem", e."type", e."sourceEntityType", e."sourceEntityId", e."idempotencyKey"
    )
    SELECT
      "accountingEventId",
      "connector",
      "syncType",
      "referenceType",
      "referenceId",
      "idempotencyKey",
      "syncLogIds",
      "syncLogStatuses",
      (count(*) OVER ())::int AS "totalContradictions"
    FROM contradiction
    ORDER BY "accountingEventId"
    LIMIT ${MAX_VOID_MIRROR_CONTRADICTIONS}
  `) as Array<VoidMirrorContradictionRow & { totalContradictions: number }>

  return {
    // Named field by field rather than spread, for the reason the sync-log select next door gives:
    // the window count rides on every row, and a spread would carry it into the finding's details as
    // if it were something about THIS document's sync rows.
    rows: rows.map((row) => ({
      accountingEventId: row.accountingEventId,
      connector: row.connector,
      syncType: row.syncType,
      referenceType: row.referenceType,
      referenceId: row.referenceId,
      idempotencyKey: row.idempotencyKey,
      syncLogIds: row.syncLogIds,
      syncLogStatuses: row.syncLogStatuses,
    })),
    // Zero rows means zero contradictions: the window count only exists where a row does.
    total: rows[0]?.totalContradictions ?? 0,
  }
}

/**
 * o3d-bnp6 (P1) — THE SYNC ROWS NO ACCOUNTING EVENT MIRRORS, ASKED FOR RATHER THAN SIFTED OUT.
 *
 * THE POPULATION is the general sync-log page's, exactly: work owed (PENDING/PROCESSING) at any age,
 * finished work (SYNCED/FAILED) inside the lookback — both status sets from the constants that page
 * uses too — narrowed to MIRRORED_ACCOUNTING_SYNC_TYPES, the only types that have a mirror to miss.
 *
 * THE QUESTION, over the WHOLE events table: is there an event, in ANY status, whose (externalSystem,
 * type, sourceEntityType, sourceEntityId) equals this row's (connector, type, referenceType,
 * referenceId) — four exact, case-sensitive equalities? An event with a NULL or different
 * externalSystem does not count. `NOT EXISTS` is probed through accounting_events(sourceEntityType,
 * sourceEntityId), so each candidate row is an index lookup.
 *
 * WHERE THIS IS NOT THE OLD IN-MEMORY TEST, stated exactly (o3d-bnp6 review L1). The old check built
 * string keys with `eventKey`/`sourceKey` and compared those. That differed from four equalities in
 * three ways, and this statement takes the four equalities:
 *
 *   • An EMPTY connector skipped the system comparison altogether (`params.externalSystem ? ... :
 *     sourceKey(...)`), so any event on the same (type, reference) counted, whatever its system.
 *   • A NULL externalSystem was spelled `'*'` in the key, so an event whose system was literally the
 *     string `*` would have matched a NULL one.
 *   • The parts were joined with `|`, so ('SalesOrder', 'x|y') and ('SalesOrder|x', 'y') built the
 *     same key and matched each other.
 *
 * None of the three is reachable from rows IMS writes: `accounting_sync_logs.connector` is NOT NULL
 * DEFAULT 'xero', and the create/upsert sites in the tree set 'xero', XERO_CONNECTOR
 * or a caller's connector, or leave the default — never an empty string; no system is
 * named `*`; and a reference type containing `|` is not one IMS uses. Where they could differ, the
 * equalities are the correct answer: each of the three made an unrelated event count as this row's
 * mirror, i.e. a false NEGATIVE in a detector.
 *
 * MEASURED, not assumed (PostgreSQL 17, EXPLAIN ANALYZE on a scratch database). The plan is a
 * sequential scan of the candidate sync rows feeding a Nested Loop Anti Join that probes that index
 * once per candidate: 42 ms at 22,200 sync rows / 20,000 events, 202 ms at 222,000 / 200,000, and
 * 1.23 s at 1,110,000 / 1,000,000 (1,010,000 index probes). Linear, once per reconciliation run, and
 * it has to be: the question is asked of every candidate row, which is the point. No index is added.
 *
 * FILTER, THEN ORDER, THEN BOUND. The bound is applied only to rows that are already findings, so no
 * volume of healthy rows can push a finding out. The page it keeps is the OLDEST: those are the rows
 * the old newest-first page threw away first, and the rows most likely to be work nobody will ever
 * do. `id` breaks ties so the same 500 come back every run.
 *
 * THE COUNT IS FROM THE SAME STATEMENT, as in collectVoidMirrorContradictions: `count(*) OVER ()` is
 * taken over the filtered set before LIMIT, so the total the truncation finding names is exact and is
 * a fact about the same snapshot as the page.
 *
 * THE LOOKBACK IS PASSED AS TEXT AND CONVERTED HERE, because `createdAt` is a `timestamp` holding UTC
 * wall-clock time (Prisma's DateTime convention) and the parameter must mean the same instant the
 * page's own `createdAt >= fromDate` means. An ISO string ending in `Z` is unambiguous as a
 * `timestamptz`, and `AT TIME ZONE 'UTC'` turns it into that wall-clock time whatever the session's
 * TimeZone is. The DB suite pins this against the page's own selection at the boundary.
 */
async function collectUnmirroredSyncLogs(
  client: AccountingReconciliationClient,
  fromDate: Date,
): Promise<UnmirroredSyncLogs> {
  const rows = (await client.$queryRaw`
    WITH unmirrored AS (
      SELECT
        l."id"            AS "syncLogId",
        l."connector"     AS "connector",
        l."type"::text    AS "type",
        l."status"::text  AS "status",
        l."referenceType" AS "referenceType",
        l."referenceId"   AS "referenceId",
        l."createdAt"     AS "createdAt"
      FROM "accounting_sync_logs" l
      WHERE l."type"::text = ANY(${[...MIRRORED_ACCOUNTING_SYNC_TYPES]}::text[])
        AND (
          l."status"::text = ANY(${[...SYNC_LOG_WORK_OWED_STATUSES]}::text[])
          OR (
            l."status"::text = ANY(${[...SYNC_LOG_WINDOWED_STATUSES]}::text[])
            AND l."createdAt" >= (${fromDate.toISOString()}::timestamptz AT TIME ZONE 'UTC')
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM "accounting_events" e
          WHERE e."sourceEntityType" = l."referenceType"
            AND e."sourceEntityId"   = l."referenceId"
            AND e."type"             = l."type"::text
            AND e."externalSystem"   = l."connector"
        )
    )
    SELECT
      "syncLogId", "connector", "type", "status", "referenceType", "referenceId", "createdAt",
      (count(*) OVER ())::int AS "totalUnmirrored"
    FROM unmirrored
    ORDER BY "createdAt" ASC, "syncLogId" ASC
    LIMIT ${MAX_UNMIRRORED_SYNC_LOGS}
  `) as Array<UnmirroredSyncLogRow & { totalUnmirrored: number }>

  return {
    // Named field by field so the window count cannot ride into a finding's details.
    rows: rows.map((row) => ({
      syncLogId: row.syncLogId,
      connector: row.connector,
      type: row.type,
      status: row.status,
      referenceType: row.referenceType,
      referenceId: row.referenceId,
      createdAt: row.createdAt,
    })),
    // Zero rows means zero unmirrored rows: the window count only exists where a row does.
    total: rows[0]?.totalUnmirrored ?? 0,
  }
}

/**
 * `duplicate_external_reference` (sync-log side) FROM THE WHOLE ELIGIBLE SET, NOT A PAGE OF IT.
 *
 * The `syncLogs` page is `createdAt DESC LIMIT 10,000`, and a pair only reports if BOTH members are on
 * it — a duplicate with one member off the page produced no finding at all, not an incomplete one.
 *
 * So the eligible rows (the page's own selection, without its LIMIT) are walked in pages ordered by
 * the reference itself, (connector, externalTransactionId, id), with a keyset cursor. Equal
 * references are therefore adjacent, a page boundary can fall inside a group, and the group simply
 * carries over: a group is judged only when the reference changes or the rows run out. Memory is one
 * page plus one group. The exemption stays where it was proved (`SyncLogReferenceGroup`).
 */
async function collectDuplicateSyncLogReferences(
  client: AccountingReconciliationClient,
  fromDate: Date,
  pageSize: number = MAX_RECONCILIATION_ROWS,
): Promise<DuplicateSyncLogReference[]> {
  const eligible = {
    OR: [
      { status: { in: [...SYNC_LOG_WORK_OWED_STATUSES] } },
      { status: { in: [...SYNC_LOG_WINDOWED_STATUSES] }, createdAt: { gte: fromDate } },
      { AND: [SHADOWED_OBLIGATION_WHERE, { createdAt: { gte: fromDate } }] },
    ],
  }
  const duplicates: DuplicateSyncLogReference[] = []
  let group: SyncLogReferenceGroup | null = null
  let groupKey = ''
  const flush = () => {
    if (group?.isDuplicate()) duplicates.push(group.toReference(groupKey))
    group = null
  }

  const readDuplicateCandidatesAfter = (position: Record<string, unknown>[], take: number): Promise<DuplicateCandidateLog[]> =>
    client.accountingSyncLog.findMany({
      where: { AND: [eligible, { externalTransactionId: { not: null } }, ...position] },
      orderBy: [{ connector: 'asc' }, { externalTransactionId: 'asc' }, { id: 'asc' }],
      take,
      select: {
        id: true,
        connector: true,
        type: true,
        referenceType: true,
        referenceId: true,
        externalTransactionId: true,
      },
    })

  // THE CURSOR IS TWO READS, so each can SEEK in the (connector, externalTransactionId, id) index. One `OR` of "after the cursor" branches
  // gives the planner no start position: it walks the index from the beginning and filters, so every page costs all the pages before it.
  // First the rest of the cursor's connector, bounded below by the cursor's reference; then, if that did not fill the page, later connectors.
  let last: DuplicateCandidateLog | null = null
  for (;;) {
    const page: DuplicateCandidateLog[] = last
      ? await readDuplicateCandidatesAfter([
          { connector: last.connector, externalTransactionId: { gte: last.externalTransactionId } },
          { OR: [{ externalTransactionId: { gt: last.externalTransactionId } }, { id: { gt: last.id } }] },
        ], pageSize)
      : await readDuplicateCandidatesAfter([], pageSize)
    if (last && page.length < pageSize) {
      page.push(...await readDuplicateCandidatesAfter([{ connector: { gt: last.connector } }], pageSize - page.length))
    }

    for (const log of page) {
      if (!isUsableSyncLogReference(log)) continue
      const key = syncLogReferenceKey(log)
      if (group && key !== groupKey) flush()
      if (!group) {
        group = new SyncLogReferenceGroup()
        groupKey = key
      }
      group.add(log)
    }
    if (page.length < pageSize) break
    last = page[page.length - 1]
  }
  flush()
  return duplicates
}

export async function collectAccountingReconciliationRows(
  client: AccountingReconciliationClient = db as unknown as AccountingReconciliationClient,
  options: { lookbackDays?: number; toDate?: Date; duplicateReferencePageSize?: number } = {},
): Promise<AccountingReconciliationRows> {
  const fromDate = reconciliationLookbackDate(
    options.lookbackDays ?? DEFAULT_RECONCILIATION_LOOKBACK_DAYS,
    options.toDate,
  )
  const [
    salesOrders, shipments, refunds, syncLogs, accountingEvents, revisionClaimLogs, unmirroredSyncLogs,
    voidMirrorContradictions, duplicateSyncLogReferences,
  ] = await Promise.all([
    client.salesOrder.findMany({
      where: {
        OR: [
          { revenueDeferredDate: { gte: fromDate } },
          { inventoryAllocatedDate: { gte: fromDate } },
          { status: { in: [...TERMINAL_SALES_ORDER_STATUSES] }, updatedAt: { gte: fromDate } },
          // Refund state is orthogonal to the lifecycle status now, so a recently
          // refunded order may sit in a non-terminal status (e.g. PROCESSING). Always
          // scan refunded orders so their credit-note/reversal evidence is checked.
          { refundStatus: { not: 'NONE' }, updatedAt: { gte: fromDate } },
        ],
      },
      orderBy: { updatedAt: 'desc' },
      take: MAX_RECONCILIATION_ROWS,
      select: {
        id: true,
        orderNumber: true,
        externalOrderNumber: true,
        status: true,
        refundStatus: true,
        revenueDeferredDate: true,
        inventoryAllocatedDate: true,
        // o3d-0qoo: the source key is built from these when present; omitting them
        // silently demotes every row to the derive-from-stamp fallback.
        revenueDeferredBatchRef: true,
        inventoryAllocatedBatchRef: true,
        // o3d-gzfm: the pass history, so earlier A2 batches are asked about too.
        allocationBatchPasses: true,
      },
    }),
    client.shipment.findMany({
      // A release record that recognised nothing raised no journal, so it has no event to expect.
      where: { shipmentJournalDate: { gte: fromDate }, NOT: { releaseOnly: true, revenueRecognizedAmount: 0 } },
      orderBy: { shipmentJournalDate: 'desc' },
      take: MAX_RECONCILIATION_ROWS,
      select: {
        id: true,
        orderId: true,
        shipmentJournalDate: true,
        shipmentJournalBatchRef: true,
      },
    }),
    client.salesOrderRefund.findMany({
      where: {
        refundedAt: { gte: fromDate },
        deletedAt: null,
      },
      orderBy: { refundedAt: 'desc' },
      take: MAX_RECONCILIATION_ROWS,
      select: {
        id: true,
        orderId: true,
        creditNoteNumber: true,
        accountingCreditNoteId: true,
        totalBase: true,
        accountingRetrySyncs: true,
        chargeback: true,
        reversalStaged: true,
        paymentState: true,
      },
    }),
    client.accountingSyncLog.findMany({
      where: {
        // o3d-bnp6: the same two sets collectUnmirroredSyncLogs reads, spelled once.
        OR: [
          { status: { in: [...SYNC_LOG_WORK_OWED_STATUSES] } },
          { status: { in: [...SYNC_LOG_WINDOWED_STATUSES] }, createdAt: { gte: fromDate } },
          // The shadows the producer-side hold recorded, inside the lookback: read so a shadowed document is not reported as
          // missing (see syncLogHasLiveEvidence). The unmirrored-row question above does not take them: a shadow has no event.
          { AND: [SHADOWED_OBLIGATION_WHERE, { createdAt: { gte: fromDate } }] },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: MAX_RECONCILIATION_ROWS,
      select: {
        id: true,
        connector: true,
        type: true,
        status: true,
        referenceType: true,
        referenceId: true,
        externalTransactionId: true,
        payload: true,
        // o3d-anu8: asked for EXPLICITLY, because a select is not a `*`. Dropping this line does
        // not fail a type-check anywhere the field is optional — it just makes every asserted row
        // arrive looking connector-confirmed, which is the defect this reads it to avoid.
        settlementBasis: true,
        // o3d-1e7sl (D6): and the pre-call proof, so the row is a complete `LedgerStandingRow`.
        abandonedBeforeRemoteCall: true,
      },
    }),
    client.accountingEvent.findMany({
      where: {
        OR: [
          { businessDate: { gte: fromDate } },
          { status: { not: 'POSTED' } },
        ],
      },
      orderBy: { businessDate: 'desc' },
      take: MAX_RECONCILIATION_ROWS,
      select: {
        id: true,
        type: true,
        sourceEntityType: true,
        sourceEntityId: true,
        businessDate: true,
        status: true,
        idempotencyKey: true,
        externalSystem: true,
        externalId: true,
        // o3d-11rf r3: read so a VOID mirror NO WRITER EXPLAINED can be told apart from one a
        // cancellation or a settlement did explain. Only the unexplained ones are reported.
        voidBasis: true,
        // o3d-1e7sl (D6): HOW a POSTED event came to be POSTED - asked for explicitly, because absent
        // reads UNRECORDED and every event would then be described as one nobody can vouch for.
        postBasis: true,
      },
    }),
    // o3d-cvj9 r7: the handovers the live mirror made on an order nothing established. Selected on
    // the ACTION alone — not by joining the events above — because the row that carries the entry is
    // the SUPERSEDED holder, and whether that row was loaded above depends on a business date that
    // has nothing to do with when the claim moved. Backed by @@index([action, createdAt]) on
    // AccountingEventLog.
    //
    // Bounded by the report's own lookback like every other dataset here. An unbounded read would
    // grow monotonically and re-report a handover that was checked and accepted years ago, and a
    // finding that can never stop appearing stops being read at all — which is the failure mode this
    // whole surface exists to avoid.
    client.accountingEventLog.findMany({
      where: {
        action: ASSUMED_REVISION_ORDER_TAKEOVER_ACTION,
        createdAt: { gte: fromDate },
      },
      orderBy: { createdAt: 'desc' },
      take: MAX_RECONCILIATION_ROWS,
      select: {
        id: true,
        accountingEventId: true,
        action: true,
        metadata: true,
        createdAt: true,
      },
    }),
    // o3d-bnp6: asked as the question it answers, like the void mirrors below, because the two pages
    // above drop exactly the rows it exists to find. See collectUnmirroredSyncLogs.
    collectUnmirroredSyncLogs(client, fromDate),
    // o3d-11rf r4: not a capped page of a table either. It is asked as the question it answers — see
    // collectVoidMirrorContradictions — because a page taken before the filter drops exactly the rows
    // this check exists to find.
    collectVoidMirrorContradictions(client),
    collectDuplicateSyncLogReferences(client, fromDate, options.duplicateReferencePageSize),
  ])

  return {
    salesOrders, shipments, refunds, syncLogs, accountingEvents, revisionClaimLogs, unmirroredSyncLogs,
    voidMirrorContradictions, duplicateSyncLogReferences, historicalBatchCutoff: fromDate,
  }
}

export async function runAccountingReconciliationReport(options: {
  client?: AccountingReconciliationClient
  persistenceClient?: AccountingReconciliationPersistenceClient
  lookbackDays?: number
  persist?: boolean
  now?: () => Date
} = {}): Promise<AccountingReconciliationReport> {
  const checkedAt = options.now?.() ?? new Date()
  const fromDate = reconciliationLookbackDate(options.lookbackDays ?? DEFAULT_RECONCILIATION_LOOKBACK_DAYS, checkedAt)
  const rows = await collectAccountingReconciliationRows(
    options.client ?? (db as unknown as AccountingReconciliationClient),
    { lookbackDays: options.lookbackDays, toDate: checkedAt },
  )
  const findings = evaluateAccountingReconciliationRows(rows)

  const report: AccountingReconciliationReport = {
    checkedAt: checkedAt.toISOString(),
    fromDate: fromDate.toISOString(),
    toDate: checkedAt.toISOString(),
    findings,
    summary: buildSummary(findings),
  }

  if (!options.persist) return report
  return persistAccountingReconciliationReport(
    report,
    options.persistenceClient ?? (db as unknown as AccountingReconciliationPersistenceClient),
  )
}

export async function persistAccountingReconciliationReport(
  report: AccountingReconciliationReport,
  client: AccountingReconciliationPersistenceClient = db as unknown as AccountingReconciliationPersistenceClient,
): Promise<AccountingReconciliationReport> {
  const persist = async (tx: AccountingReconciliationPersistenceClient) => {
    const run = await tx.accountingReconciliationRun.create({
      data: {
        fromDate: report.fromDate ? new Date(report.fromDate) : null,
        toDate: report.toDate ? new Date(report.toDate) : null,
        status: 'COMPLETED' satisfies AccountingReconciliationRunStatus,
        totalCount: report.summary.total,
        warningCount: report.summary.warning,
        criticalCount: report.summary.critical,
        // o3d-11rf r5: the same sentinels are ALSO written as findings, because they are worth
        // reading beside the rows they describe. But a finding is subject to the reader's page and
        // this is not, and `totalCount` above cannot substitute: it counts findings, and says
        // nothing about whether the DATASETS behind them were complete.
        truncations: toJsonInputValue(reconciliationTruncations(report.findings)),
      },
    })

    if (report.findings.length > 0) {
      await tx.accountingReconciliationFinding.createMany({
        data: report.findings.map((finding) => {
          const entity = findingEntity(finding)
          return {
            runId: run.id,
            severity: finding.severity,
            code: finding.code,
            entityType: entity.entityType,
            entityId: entity.entityId,
            message: finding.message,
            details: toJsonInputValue(finding.details),
            status: 'OPEN' satisfies AccountingReconciliationFindingStatus,
          }
        }),
      })
    }

    return {
      ...report,
      runId: run.id,
      persisted: true,
    }
  }

  return client.$transaction ? client.$transaction(persist) : persist(client)
}

/**
 * A run as this reader hands it out: the row, plus the INTERPRETATION of its completeness column.
 *
 * o3d-11rf r6 — the raw `truncations` is still there, because the run view renders the sentinel
 * messages, but nothing downstream has to know that NULL is not `[]` in order to be right about it.
 * A caller that wants "was this run complete?" reads `completeness.state`; the only way left to get
 * that wrong is to ignore this field and re-derive it from the raw column, which greps.
 */
export type ListedAccountingReconciliationRun = PersistedAccountingReconciliationRun & {
  completeness: AccountingReconciliationCompleteness
}

export async function listAccountingReconciliationRuns(
  client: AccountingReconciliationPersistenceClient = db as unknown as AccountingReconciliationPersistenceClient,
  options: { limit?: number; includeFindings?: boolean } = {},
): Promise<ListedAccountingReconciliationRun[]> {
  const take = Math.min(Math.max(options.limit ?? 25, 1), MAX_RECONCILIATION_LIST_RUNS)
  const runs = await client.accountingReconciliationRun.findMany({
    orderBy: { createdAt: 'desc' },
    take,
    include: options.includeFindings
      ? {
          findings: {
            orderBy: { createdAt: 'asc' },
            take: MAX_RECONCILIATION_FINDINGS_PER_RUN,
          },
          _count: { select: { findings: true } },
        }
      : { _count: { select: { findings: true } } },
  })

  return runs.map((run) => ({ ...run, completeness: readReconciliationCompleteness(run.truncations) }))
}

export type AccountingReconciliationFindingStatusUpdate = {
  finding: PersistedAccountingReconciliationFinding
  priorStatus: AccountingReconciliationFindingStatus
}

export async function updateAccountingReconciliationFindingStatus(
  findingId: string,
  status: unknown,
  actorId?: string | null,
  client: AccountingReconciliationPersistenceClient = db as unknown as AccountingReconciliationPersistenceClient,
): Promise<AccountingReconciliationFindingStatusUpdate> {
  const normalized = normalizeFindingStatus(status)
  if (!normalized) {
    throw new Error(`Invalid accounting reconciliation finding status: ${String(status)}`)
  }

  const update = async (tx: AccountingReconciliationPersistenceClient) => {
    const prior = await tx.accountingReconciliationFinding.findUnique({
      where: { id: findingId },
    })
    if (!prior) throw new Error(`Accounting reconciliation finding not found: ${findingId}`)

    const priorStatus = normalizeFindingStatus(prior.status)
    if (!priorStatus) {
      throw new Error(`Invalid existing accounting reconciliation finding status: ${prior.status}`)
    }

    const finding = await tx.accountingReconciliationFinding.update({
      where: { id: findingId },
      data: {
        status: normalized,
        statusUpdatedAt: new Date(),
        statusUpdatedBy: actorId ?? null,
      },
    })

    return { finding, priorStatus }
  }

  return client.$transaction ? client.$transaction(update) : update(client)
}
