# Refund in transit (slices 1 and 2 of 3, plus the operator tooling)

A refund of goods that were shipped does not mean the goods are back. Today IMS restocks them the moment the refund
is recorded, and a second restock follows when the Mintsoft returns inbox sees the parcel arrive. This work holds the
returned units **in transit** until they arrive.

This page describes slice 1 (the document, the refund routing, the transit journal and the transit sub-ledger) and the
arrival half of slice 2 (the returns inbox clears the document). It ships **switched off**: no migration turns it on.
**Enabling `refund_returns_in_transit_enabled` is a cut-over step** for whoever runs the cut-over. Arrival clearing, the operator write-off, the aging alert and the Returns in transit panel are built (see "Operator write-off, alert and panel"); slice 3 is not: read "What is not built yet" first.

## Arrival (slice 2, first half)

Restocking a Mintsoft returns inbox item (`restockMintsoftReturnInboxItem`) for an order that has open, **valued**
return expectations clears them, in the inbox transaction, under the order lock:

* Matched by order and product against **all** open documents, oldest refund first, line by line. A part-arrival clears
  part of a line; the units beyond every open document (an over-return, a refund made before the switch, no refund) are
  booked as the plain restock they always were. If the oldest open document that would take a unit is **not valued yet**
  (its refund's accounting staging is still running or retrying), the whole arrival is **held**: nothing is restocked,
  not even as a plain restock, and the operator sees "held, refund not valued yet". Nothing retries it by itself: the
  operator restocks the inbox item again once the refund is valued. An older unvalued refund is never skipped for a newer
  valued one.
* The ledger leg is decided under the order lock **before anything is written**, and an arrival clears transit only against
  a refund transit debit that is proven queued, in that debit's own ledger:
  * the refund's COGS reversal row (found by its recorded key) is not there yet, or the refund still owes its accounting:
    the arrival is **held** (`awaiting_refund_journal`);
  * the row exists but accounting is off or another connector is active than the one the debit sits in: **held**
    (`awaiting_accounting`), so stock is never booked without the journal that moves its value out of transit;
  * the row's ledger standing proves the debit never reached the ledger (a producer-hold shadow, or an orphan proven not
    posted): it will not be, so the units are restocked with **no clearing journal and no sub-ledger row** (the same as the refund side,
    which writes none for a shadow) and a WARNING is logged;
  * a row whose standing is unproven (failed with no proof, an operator's not-posted): **held** (`awaiting_refund_journal`),
    a person decides;
  * a held arrival writes nothing and is retried by the operator restocking the inbox item again.
* Stock: one `RETURN_INBOUND` movement per cleared line, with cost layers at the refund's own dispatch-cost snapshot (a
  line's snapshot is consumed in order, so the first units' cost goes to the first arrival). This also fixes the old
  inbox restock creating stock with no layer when it clears a document.
* The line's `qty_received` rises and the document's status is re-derived (closing it when nothing is outstanding).
* Ledger, only when the refund really debited Stock in Transit (the document recorded a journal key): a `STOCK_RECEIPT`
  journal DR Inventory / CR Stock in Transit at the cleared value, dated the arrival's business date (the inbox row's
  received date, never later than now), and a negative `CUSTOMER_RETURN_IN_TRANSIT` sub-ledger row under the same key
  in the same transaction, on the queue's own answer and never for a shadowed journal. A refused journal or an unmapped
  account rolls the whole arrival back (the inbox row stays unrestocked); with accounting off the arrival still books
  its stock and records a WARNING.
* The value released is cumulative: an arrival journals round(value received after it) minus round(value received
  before it) at 2dp, so no cent is lost between arrivals (3 x 0.333333 clears 1.00) and an arrival too small to move a
  cent records its quantity and carries the value forward. What was actually journalled is stored on the document
  (`transit_cleared_amount`, advanced only when a clearing journal was queued and not shadowed) and each clearing is the target
  for everything received so far minus that figure, so a missed clearing is made up by the next one. The arrival that
  closes the document clears exactly what the refund posted (its 2dp journal total). The sub-ledger row equals the journal, except that the closing arrival also takes
  the sub-penny residue of the refund's 6dp row, so the document's rows net to exactly zero.

## The switch

Setting `refund_returns_in_transit_enabled`. It reads exactly `true`; any other value, including an empty or absent
row, is off. It is an **ADMIN system switch** with no settings screen (the settings page refuses keys it does not list):
set it with the settings command, never by SQL:

```
npm run settings:get -- --key refund_returns_in_transit_enabled
npm run settings:set -- --key refund_returns_in_transit_enabled --value true --by <name> --reason "<text>" --yes --confirm-admin
```

Without `--yes` the command is a dry run. It is **off by default**. **Turn-on guard:** while Xero sync is on, turning it on is
refused unless the **Stock in Transit** account (`xero_transit_account`) and the **Inventory** account (`xero_inventory_account`)
are mapped, in the dry run and again inside the write transaction: the refund's COGS reversal debits Stock in Transit and the
arrival's clearing journal credits it, and both fail closed without the accounts. With Xero sync off nothing posts, so no
account is required. Turning it off is never refused (refunds already in transit stay in transit and clear on arrival).
With it off, a refund behaves exactly as before: the units are restocked at refund time and the COGS reversal debits Inventory.

The decision is taken **once per refund**, inside the refund transaction under the order lock, and stored on the
refund (`return_in_transit`). An accounting retry reads the refund, never the switch, so a switch flipped between a
refund and its retry cannot make one refund's journal debit Inventory on one attempt and Stock in Transit on the next.
A refund is in transit only if it returns stock (it has a return warehouse) and is not a chargeback.

## Recommended WooCommerce returns setup

When you refund **returned goods** in WooCommerce, enter the refunded **quantity** and **untick "Restock refunded items" on every refund (WooCommerce ticks it by default)**:

* WooCommerce's own stock is **not** raised, so no back-in-stock emails go out and the storefront never shows units that are
  not on a shelf yet.
* IMS books the return from the refund's quantity: into the default return warehouse at refund time (switch off), or as a
  return expectation in transit until the parcel arrives (switch on). IMS then pushes its own stock level to the storefront.
* **Caveat:** that holds only with `refund_returns_in_transit_enabled` **on**, or when the default return warehouse does not sync to the store. With the switch off IMS restocks into the default return warehouse at refund time and forces a stock push, so if that warehouse syncs to the store the store shows the units, and can send back-in-stock emails, before the parcel arrives.
* A **money-only** refund (quantity 0, an amount on a goods line, shipping or a fee) moves **no stock** in IMS and writes no
  return expectation.

## What a refund does when it is in transit

| Step | Legacy (switch off) | In transit (switch on) |
|---|---|---|
| Stock | `RETURN_INBOUND` movement, stock level up, a cost layer per snapshot row | nothing: no movement, no stock level, no cost layer |
| Available to sell, allocate, push to the storefront | yes, at refund time | no: the post-commit allocator and storefront stock push receive an empty list |
| COGS reversal journal | DR Inventory / CR COGS | DR **Stock in Transit** / CR COGS, same amount, date and idempotency key |
| Transit sub-ledger | no row | `+` the 6dp reversal base, source `CUSTOMER_RETURN_IN_TRANSIT`, same key as the journal |
| Document | none | one `return_expectations` row per refund, one `return_expectation_lines` row per (refund line, product) carrying the dispatch-cost snapshot; written in the refund's own transaction (see "Nothing committed without its companion") |
| Account missing | n/a | no Stock in Transit account configured: staging fails closed, the refund stays on the accounting retry list, **no Inventory fallback** |

The value on the document is the refund's own dispatch-cost snapshot (the originally posted COGS), summed unrounded and
rounded to 6dp once: the same arithmetic as the reversal's 6dp base, so the two compare exactly with no tolerance. A
difference is recorded as the activity `return_expectation_value_mismatch` (counts only).

The transit sub-ledger row is written in the same transaction that queues the journal, on the queue's own answer, and
**not** when the producer seam recorded the journal as a shadow: a shadow posts nothing, so a sub-ledger row for it
would be a movement the general ledger never makes and the daily transit reconciliation would flag it for ever.

## Nothing committed without its companion

A refund that routes its goods in transit must never commit without the records that make the goods traceable. Every
step of the refund flow that writes a companion record was audited for a committed-but-companion-missing state:

| Step | Companion record | Same commit as | If the step fails or the process dies between steps |
|---|---|---|---|
| Refund created | mode flag `return_in_transit` | the refund INSERT (one statement) | cannot be missing: it is a column of the row |
| Refund created | the return expectation document (unvalued, from the refund's quantities) | the refund transaction, under the order lock | a failed document write rolls the WHOLE refund back (tested); a replayed webhook finds the committed refund and its document |
| Accounting staging | the document's cost snapshot, `valued_at` and ledger link (journal key and amount) | the staging transaction that persists the staged syncs and the refund's staging witness | a failure while valuing rolls the staging back with it; the refund stays owing its accounting (`accounting_retry_required` is armed at the refund INSERT, whenever staging will follow) and the retry values the document |
| Accounting retry (initial, persisted-sync replay, re-stage) | same as staging | the retry's staging transaction | a retry that finds persisted syncs FIRST verifies the document: valued and linked to the persisted journal, or rebuilt from the refund's own stored cost snapshot and valued against the journal's amount (an earlier build may never have written it); if it cannot be rebuilt (snapshot or layer missing, or the snapshot does not add up to the journal) the replay refuses, with a closed code, and hands no journal back; a retry that re-stages values it |
| Journal queued | transit sub-ledger row | the transaction that queues the COGS reversal, on the queue's own answer | a crash after the staging commit and before the queue leaves the obligation armed; the queue and the row are one commit, so the row exists exactly when a non-shadow journal is queued |
| No staging to follow (accounting off) | none to wait for | the document is valued in the refund transaction | n/a |

An unvalued document is not usable: nothing may receive against or write off a document with `valued_at` null (slice 2
must enforce it, and the settle step refuses a document that already carries an accounted quantity). Replacing the
document's lines is allowed only while unvalued, and a valued document is never rewritten (first write wins).

### Successive partial kit refunds

Later partial refunds of a kit take what earlier refunds already returned from their `RETURN_INBOUND` movements, or, for an
in-transit refund (which writes none until its goods arrive), from its return document lines (per refund line and component).
A second partial refund of a part-shipped kit therefore never raises a second expectation for components already on the first
document.

## Accounting accepted by the owner

* Refund: DR Stock in Transit / CR COGS (slice 1).
* Arrival: DR Inventory / CR Stock in Transit at the snapshot cost (slice 2).
* Never returned: after the alert (30 days, configurable) an operator writes the units off to COGS, DR COGS / CR Stock
  in Transit. There is no separate write-off account (built).
* The existing Stock in Transit account is used, so the existing daily transit reconciliation covers the new source.

## Operator write-off, alert and panel

Built in `lib/domain/sales/return-expectation-writeoff.ts` (domain), `app/actions/returns-in-transit.ts` (actions, gates) and Stock Control > Returns in transit (screen). Operator help: help-docs/stock-control.md.

* **Proof rule (owner, 2026-12-12).** A physical return is proven only by units booked into a quarantine warehouse, OR booked into a warehouse of type RESTOCK (by type only, never by name or code), OR a logged Fulfillable (Mintsoft) return that is not dismissed. One shared rule (`lib/domain/inventory/physical-return-proof.ts`) and ONE CLAIM MODEL (`lib/domain/inventory/return-parcel-ledger.ts`) read by all three readers: the backorder gate (`loggedWmsReturnUnitsAvailable` / `splitReturnedProductsByProof`), the panel and write-off (`loadProof`), and the arrival (`receiveReturnAgainstExpectationsTx`). Per (order, product), in COMPONENT units, the ledger shares the PARCELS (logged, non-dismissed, non-erased, non-adopted `wms_returns_inbox` rows, ordered by `received_at` else `created_at`, then id) out to the CLAIMANTS in one fixed order (oldest first, by the refund's creation for a restock-at-once refund and the document's creation for a document, then a fixed tie-break): (1) a restock-at-once refund (a RETURN_INBOUND / `SalesOrderRefund` booking, no document) claims the units it booked WHATEVER the warehouse (a booking into quarantine or a RESTOCK-type warehouse proves its own refund but still uses up a parcel, so that parcel never proves another refund); (2) a document line claims its RECEIVED units (PINNED to the RESTOCKED rows whose restock cleared them: `wms_returns_inbox.cleared_lines`, `[{lineId, qty}]`, written by the restock in the same update that sets RESTOCKED, so a later restock can never take back a parcel that already proved a released refund; LEGACY rows restocked before the pin existed have `cleared_lines` NULL, and the received units no pin accounts for take the earliest restocked NULL rows by date, a deterministic fallback; capped by the rows still logged, so an erased row stops holding) and its OPEN units (qty - received - written off, assigned only to parcels that are not yet RESTOCKED, because a restocked parcel is spent and can never arrive again, so an open unit parked on it could be neither received nor written off; an in-transit refund never proves itself by its aimed warehouse, because it books nothing and its arrival can be restocked anywhere). Each claimant takes the earliest eligible parcels. FENCES: a booking never takes a parcel logged once a LATER document of the order and product existed (that parcel is the document's); a parcel already RESTOCKED, or resolved WITHOUT a restock (REPLACED, REFUNDED_ONLY, INSPECT, when it says when), before a claimant existed was an earlier return's. NEW, UNDER_REVIEW and QUARANTINED rows are never fenced. A row with no quantity proves nothing. An adopted row (`refund_inbox_adoptions`) belongs to its adopter. The ARRIVAL of a parcel clears only the open document units the ledger assigned to THAT parcel (`byParcel`), in the ledger's claim order; a parcel assigned to a restock-at-once refund clears no document. The remainder of an arrival is netted by `netUnpricedReturnRowsAgainstRefunds` against ONLY units that restock-at-once refunds already booked into stock (returned by the arrival as `bookedByRefundQty`): the units of THIS parcel the ledger assigned to bookings (`bookingsByParcel`), plus, from the parcel's UNASSIGNED units, the booking shortfall (units a booking booked that the ledger could match to no parcel, because the fence keeps it off parcels logged after a later document, closed or written off included) less the units OTHER rows already used it up for: a RESTOCKED row's covered units (its quantity less what its restock booked, which includes the document units it cleared, so a legacy row without `cleared_lines` counts right, less the units the ledger gives a booking from it), and the unassigned units of a row closed as Refunded only (what the refusal tells the operator to do). A row only counts for a booking it is not fenced from: one resolved BEFORE the booking existed was an earlier return's (the ledger's resolved-before-claimant rule) and never stands for it. Rows a refund adopted are left out. The cover is therefore used exactly once: a refused parcel uses up nothing until the operator closes it, and after that a later genuine parcel is booked normally. Those units were booked back when the refund was made, so the restock is refused (Mark the item Refunded only) and stock is never booked twice for one physical unit; the refund itself stays held by the gate. Adoption (`findRestockedInboxesToAdopt`) charges document receipts to the rows pinned to them first, so a refund never adopts a parcel that cleared a document. Open document units never cover a parcel: a parcel the ledger gave to nobody, or whose document units sit on another parcel, is booked and valued as a plain restock. The panel's "in transit" = outstanding - proven; a write-off of more than that is refused (`writeoff_already_proven_returned` when the shortfall is proven units). Erasure of a returns-inbox row (personal-data erasure works order-wide) removes the parcel, whatever warehouse it was restocked into; a RESTOCKED row cannot be dismissed. The returns-in-transit switch is not read: it only decides which claimants (bookings or documents) an order has.
* **Write-off.** Permission `returns.write_off` (ADMIN, MANAGER, FINANCE; FINANCE holds no `stock_control`, so the list is readable with `stock_control` OR `returns.write_off`); reason required; confirmation; per-line quantity (partial allowed; never trimmed, a quantity above what is in transit is refused). Under the order lock and the document's line locks, in one transaction: `qty_written_off` rises, the status is re-derived, an audit row (`return_expectation_write_offs`: user, reason, lines, value, journal key) is written, and the journal `INVENTORY_ADJUSTMENT` (referenceType `ReturnExpectationWriteOff`, one posting per confirmation) DR Cost of goods sold (`xero_cogs_account`) / CR Stock in Transit is queued through `queueAccountingSyncTxWithOutcome`, so the producer hold decides live, shadow or nothing; the negative `CUSTOMER_RETURN_IN_TRANSIT` sub-ledger row AND the positive `cogs_subledger_movements` row (`RETURN_WRITE_OFF`, same key, date and amount as the journal; it is also in the COGS cross-check flows) are written on the queue's own answer and never for a shadow (`lib/domain/sales/return-expectation-writeoff-journal.ts`, the one place the journal is posted). The COGS account is read for the active connector through the transaction (after the mapping lock, which covers the inventory and transit rows only). A write-off whose journal type is switched off (`xero_sync_inventory_adjustment`) is refused (`writeoff_journal_not_configured`). The ledger side is decided before anything is written with the arrival's own `resolveClearingMode` (same holds: `awaiting_accounting`, `awaiting_refund_journal`).
* **Value.** Arrivals consume a line's cost snapshot from the front, write-offs from the back, so they never price the same unit. The journal is cumulative like the arrival's (2dp of everything written off less what was journalled: `transit_written_off_amount`); each unit's value goes to the account of what happened to that unit (arrived: Inventory, written off: COGS), journalled or not. The event that closes the document first makes up what the other stream left unjournalled (a closing write-off clears the arrived value less `transit_cleared_amount` to Inventory; a closing arrival posts the written-off value less `transit_written_off_amount` to COGS), then clears exactly what is left of the posted amount in its own stream, and the document's sub-ledger rows net to zero. A catch-up that cannot post (held by the writer switch, or its journal type off) is logged at ERROR with the amount left in Stock in Transit. `ledger_outcome` is `journalled` only when a journal was queued; `nothing_to_post` when no cent was owed yet.
* **Idempotency.** `request_key` (one per confirmation dialog) is unique: a replay returns the first result and posts nothing; a new key finds the units consumed and is refused.
* **Alert.** `return_in_transit_overdue` (warning, notifiable) per document in the accounting invariant report, raised by the nightly invariant-check cron when the age in whole days is at least `return_in_transit_alert_days` (default 30); `return_in_transit_check_failed` if the check itself fails. Proven-back units are excluded.
* **Accounts.** A missing Stock in Transit or COGS mapping of the active connector refuses the write-off (`writeoff_accounts_not_configured`), so nothing is posted to a guessed account. There is no separate write-off account.

## What is not built yet

With the switch on:

* Nothing writes off a document automatically: after the alert an operator decides.

| Slice | Content |
|---|---|
| 2 (built: arrival) | Returns inbox receives against the document (matched by order and product, oldest refund first, partial and over-return handling), the arrival journal and sub-ledger row |
| 2 (built: operator tooling) | The operator write-off, the 30-day alert and the "Returns in transit" panel |
| 2 (not built) | Early returns auto-clearing when unambiguous (a return before its refund), and the receipts table |
| 3 | A forced storefront stock push for the refunded products on the refund webhook, behind `wc_stock_sync_enabled` |
| later | Unshipped-first booking for storefront refunds (see "Refund of a partly shipped line"); the WooCommerce-side restock filter |

## Refund of a partly shipped line

The units that come back are whole refunded units, up to what shipped on that line and no earlier refund returned: one
unit of a plain line per refunded unit, and the line's pinned recipe for a kit. Refunding 1 of a line with 3 of 5 shipped
expects (or restocks) 1 unit.

Units an earlier refund adopted from the returns inbox count as returned, so a later refund does not return them again.
A kit line whose recipe cannot be read (a damaged pin, or a kit graph that cannot be expanded) falls back to the
shipped/ordered ratio for that line only.

### Which units the accounting books

A refund made in IMS with **no return warehouse**, that is not a chargeback and adopted no returns-inbox arrival, brought
nothing back, so it books **unshipped** units first (up to what no committed shipment covers), then shipped ones. Its
Unearned Revenue is reversed, and its Allocated Inventory is relieved as far as a cost basis exists for units that will
never ship: a backordered or unallocated unit is still booked as unshipped, with no Allocated relief.

A **storefront** refund (not a chargeback) books **undispatched** units first too, except the units a logged return
covers. The split is made when the refund is recorded, stored on the refund line (`booked_unshipped_qty`) and never
worked out again. Its returned units are only the rest, with or without a return warehouse, and it adopts an already
restocked arrival whether returns in transit is on or off.

Every other refund (made in IMS with a return warehouse, even one that ended with nothing to return; an adopted arrival
on an IMS refund; a chargeback) books **shipped** units first, as before.

**The cost pins after a refund.** An allocation row's pins are every unit Group A2 debited for it that has not been
reversed. Units shipped, or relieved by a refund, stay in the pins and are netted when read, by the row id their shipment
or refund entry names. So a re-allocation or a release after a refund does not reverse the refunded units a second time,
and a row that grows after one is debited for the grown units. The row's posted amount is rewritten with its pins. A
refund of unshipped units takes the **newest** pins, because dispatch consumes the oldest layers first. Rows written
before the posted unit cost was recorded on each pin take what the row's amount leaves for them; where any pin lacks it,
a missing pin is not reported as lost basis. No existing order is repaired: one whose Allocated Inventory was already
wrong stays wrong until corrected by hand.

**Chargeback on a partly shipped order.** It credits everything, so it consumes the shipped units (COGS stays, nothing
restocked) and then the unshipped ones: their Unearned is reversed and their Allocated released, as far as a cost basis
exists (backordered units have none, and that no longer fails the staging). `booked_unshipped_qty` on the chargeback line
records the units not sent; demand netting already cancels a chargeback in full, and the external-dispatch shortfall check
(`external-fulfillment.ts`) cancels exactly those recorded units while the sent ones still count as gone. An accepted
warehouse despatch then writes a WARNING (`external_fulfillment_cancelled_units_check`) for such units, after a chargeback
or a full refund without a return, unless the warehouse's quantities show that only booked units went. A backordered
line's units with no cost basis never fail a refund of any kind, including units allocated after Group A2 ran. Units A2
debited whose pin is missing fail the staging when the line's pins are worth more than a penny less than A2 debited.
Known limits, where a missing basis passes with no warning: the allocation row itself is gone; the row carries no A2
amount; the missing part is worth a penny or less (zero-cost units included); extra pins on the line hide it; the
reservation release has already shrunk the rows; or every missing unit is still needed by units yet to ship. A chargeback
recorded before the column (NULL) still counts wholly as gone there. No new warehouse call is made: a full refund is
handled by the warehouse sweep as before.

Worked example (price 10, cost 4, ordered 5, 3 shipped and journaled): invoice 50 less credit note 50 = Sales 0,
Unearned 0, Allocated 0, COGS 12 (the chargeback's loss; there is no separate chargeback account), no stock added,
reservation 0.

The decision is stored on each refund line (`sales_order_refund_lines.booked_unshipped_qty`, in line units, 0 when none).
Later refunds and the Group B true-up (batch and preview) replay that column and never infer the split from the snapshot.
NULL means the line was booked before the column existed, shipped-first. Nothing is backfilled, so what such a refund left
standing stays for a person to correct: its share of Allocated, and its Unearned too unless it covered every unit that
had not shipped (then the Unearned sweep cleared Unearned at the time). A storefront refund with no return warehouse books
shipped-first, but the "is anything still unshipped" check behind the Unearned sweep keeps counting it as unshipped, as
before.

**Dispatched units are Group B's.** Staging reads journaled shipments, but a unit on a shipment that is `SHIPPED` and not
yet journaled has left as well: no refund (made here, from the shop, or a chargeback) takes its allocation basis, so
Group B relieves it once. With `refund_returns_in_transit_enabled` off, a return of such a unit is reversed by Group B's
own return credit (DR Inventory / CR COGS in the same journal). A dispatched line with no cost on record cannot take a
return at all. The recorded `booked_unshipped_qty` never counts a dispatched unit.

A **full** refund with no return keeps the order's deferral and allocation stamps while a dispatched shipment is still
waiting for the batch (only the value of what never shipped is given back to Inventory), so Group B books its COGS as
usual and the batch preview lists it. A refund that un-staged the order, or one made before the batch ever deferred it, is
costed straight out of Inventory when the batch journals the shipment. The withheld-allocation release waits until the
batch has journaled.

A full refund made before this rule, whose dispatched shipment the batch never journaled, is picked up by the next run
(order with an accounting invoice): its cost is booked then. Check for a manual COGS journal for it first, so that the
cost is not booked twice.

The exception is a fully refunded, never deferred order whose goods came back but whose refund does not record what came
back from the waiting shipment (no return cost split and no list of the shipments the units came from that is clear of
it; in transit, no early credit). A refund that returned nothing from the waiting shipments does not count. The order's
shipments are left uncosted, and the batch logs `daily_batch_full_refund_return_not_costed` once for the order; a refund
whose accounting is still to be staged is not reported until it has been. If some dispatched goods did not come back,
book their cost to COGS by journal.

The same warning names a fully refunded order that still carries its inventory allocation stamp but not its revenue
deferral stamp: neither pass of the batch takes its dispatched shipments.

**A refund still waiting to queue its journals** (its staging committed, the accounting retry has not run) is netted out
of the deferral by the batch and its preview from the amount recorded on the refund, so the batch does not release
revenue the retry is about to reverse.

**In transit, the COGS of a dispatched unit is reversed early.** With the setting on there is nothing back on the shelf
for Group B's return credit to debit Inventory with, so the refund itself reverses the unit with the usual in-transit
`COGS_REVERSAL` (DR Stock in Transit / CR COGS), and the return document records that journal. Arrival, write-off and
accounting retry then work as for a journaled unit, and the document covers journaled and unjournaled units alike.

- **COGS reads low until the next daily batch**, which debits it for the shipment. A period closed between the two
  carries the credit without the debit.
- Only units the batch will cost are reversed: the order is deferred, or carries the invoice IMS raised **when the
  refund is made**. With neither, nothing is credited and the arrival only books the stock.
- **Known fault: an invoice raised after such a refund.** The batch then journals the shipment's full cost and nothing
  credits the returned units, so COGS is too high by their cost until someone corrects it. A full refund is not affected:
  its shipments are left uncosted (above). For a partial refund the batch logs
  `daily_batch_in_transit_return_cogs_not_credited` once for the order, with the amount (the issued cost recorded on the
  refund) and the journal to enter by hand, all CR COGS: DR Stock in Transit while the parcel is outstanding, DR
  Inventory once it has arrived, nothing for units written off. Where the return is part arrived, part written off, or
  the refund recorded a transit debit for other units, it gives the total and asks for the return to be checked.
  - With no transit debit on the return document, an arrival and a write-off post **no journal**. So after a DR Stock in
    Transit correction, the arrival needs a second journal, DR Inventory / CR Stock in Transit, and a write-off reverses
    the first. Nothing IMS posts later repeats the correction.
  - A journal entered outside IMS has no sub-ledger row, so the COGS and Stock in Transit reconciliations show it.
- The unit is valued at the issued cost on the shipment line. A landed cost that lands later stays in COGS, as for a
  journaled unit.
- A shipment line with no cost snapshot (costed by the batch from the allocation) is not reversed. The refund logs
  `refund_in_transit_cogs_not_reversed`; move its cost out of COGS by journal once the batch has run.
- Whether a refund is in transit is what was recorded on it, not the setting when the batch runs, so switching the
  setting in between neither repeats nor drops the reversal.

In-transit refunds made before this rule are not restated: their returned cost is still in COGS and needs a journal.

A lost Group A2 journal is rebuilt for a fully refunded order that keeps its stamps for Group B (no unresolved
allocation basis on any of its refunds, and a dispatched shipment relieved through Allocated Inventory).

The Unearned sweep still asks only about journaled shipments: a refund that brought nothing back counts against what is
not journaled, however much of it was recorded. So a unit on a pick that is then cancelled does not leave Unearned
standing; its Allocated (the unit was booked as shipped while the pick held it) stays for a person to correct.

One ordering still leaves cost in Allocated: a refund made after Group A1 but before Group A2, while the refunded unit's
reservation is still held. A2 then debits the unit that will never ship. The reservation release that follows a refund
normally runs first, and A2 then debits only what ships.

## Outbound writers

Slice 1 adds **no new outbound writer**. The only journal involved is the existing `COGS_REVERSAL`, whose debit account
changes for an in-transit refund; it goes through the same enqueue, the same producer seam (legacy, live, shadow;
`PRODUCER_HOLD_ENFORCED_DESTINATIONS` unset is byte-identical to legacy) and the same ownership-map row
(`xero.inventory.journals`) as before. `npm run writers:check` and `npm run check:shadow-readers` need no new row.
Arrival adds one producer of an existing type (`STOCK_RECEIPT`, in `return-expectation-receipt.ts`), declared in the producer census under `xero.inventory.journals`. The write-off adds `INVENTORY_ADJUSTMENT` (`writeOffReturnExpectationTx`, declared in the same census row family).

## Readers of the COGS reversal that were audited

Anything that assumes a refund's COGS reversal debits Inventory had to be found. None reads the debit account:

| Reader | What it reads | Affected? |
|---|---|---|
| `cogs-gl-reconciliation` | the COGS account's period movement against the COGS sub-ledger | no: the credit to COGS and the COGS sub-ledger row are unchanged |
| inventory GL reconciliation | GL Inventory against the sum of cost-layer value | improves: no layer exists for in-transit units, and no longer a debit to Inventory for them |
| transit GL reconciliation | GL Stock in Transit movement against the transit sub-ledger | covered: the new source adds the row that matches the new debit |
| accounting invariants, reconciliation | the existence and type of the refund's sync rows | no: type and reference are unchanged |
| `prior-posting-evidence`, `unrecorded-posted-document`, `compacted-followup-loss`, `mirrored-sync-types` | type-keyed tables | no |
| `landed-cost-service`, `cost-layers` (shipment COGS revaluation, also type `COGS_REVERSAL`) | shipment-scoped reversals, not the refund's | no |

## Review themes audited up front

| Theme | Where it applies | What was done |
|---|---|---|
| Decision and write apart (TOCTOU) | the switch is read once under the order lock and persisted on the refund; the retry reads the refund | the document is created under a per-refund transaction lock; a recorded ledger link is never changed and a different one is refused |
| Starved oldest-first queue | none added | n/a |
| False findings for items from before the cut-off | refunds made before the switch have `return_in_transit = false` and no document | no backfill; they read as legacy and are never judged by the new rules |
| Unreadable treated as fine | the switch read throws instead of answering off; a missing Stock in Transit account fails closed; the plan refuses a row it cannot attribute | tests for each |
| Count or aggregate standing in for identity | lines are per (refund line, product), not per product; every line must belong to the refund (the foreign key alone would accept another refund's line) | database test |
| Ordering from timestamps | none: order is by the document's own keys | n/a |
| Looks empty so skipped | an empty return creates no document, by an explicit `none` outcome, not by a quiet skip | test |
| Outcome stays OK after a recorded failure | a staging failure leaves the refund flagged for retry and creates no document; the value mismatch is recorded as a WARNING | tests |
| Secrets or untrusted values in text | closed codes and counts only (`return_expectation:<code>`, the mismatch activity) | test asserts no SKU in the text |
| Double posting | the journal key and the sub-ledger key are the existing COGS reversal key (first write wins); one document per refund (unique); the retry and the first attempt cannot both create it | unit, database and concurrency tests |
| Rounding and tolerance | money and quantities are `Decimal`; one rounding of the unrounded sum at 6dp; the comparison with the journal base is exact | plan tests |
| Shadow | the transit row is not written for a shadowed journal | unit and source-pin tests |

## Migration

Additive. One column with a constant default (`sales_order_refunds.return_in_transit`, false), one enum and two new
tables nothing else reads. Safe on a populated database while the previous build serves: it omits the column on INSERT
and gets the legacy default. CHECK constraints hold the invariants in the database: a line's received plus written-off
quantity never exceeds its quantity, and a document's ledger key and amount are both present or both absent. The
factory reset clears the new tables first.

* **Journal that cannot be posted (held / switched off).** A write-off that would CLOSE the document is refused while the inventory adjustment journal is held by the producer hold (`writeoff_journal_held`) or switched off (`writeoff_journal_not_configured`), and so is a closing write-off whose Inventory catch-up could not be journalled: a closed document is out of reach of every later arrival and write-off, so nothing may close with value still in Stock in Transit. A non-closing write-off held by the hold is accepted (the closing arrival or write-off posts what is owed). An ARRIVAL that closes the document and owes the COGS leg of earlier un-journalled write-offs: switched off refuses the restock (mapped on the restock screen); held leaves the owed value out of the transit sub-ledger residue (the sub-ledger keeps showing it open, as the GL still holds it) and raises an exception-inbox item (kind `return_writeoff_journal`) whose remedy says NOT to hand-post a bare DR COGS (it would have no COGS sub-ledger row).

## Readers that must not count in-transit units as returned

An in-transit refund (`returnInTransit`) has a return warehouse but books no stock. `lib/domain/sales/in-transit-returned-units.ts` (`loadProvenReturnedUnitsByRefund`) gives, per refund and product, the units PHYSICALLY back: the document line's `qty_received` plus the outstanding units the shared proof allocation proves (written-off units count for nothing). The readers that used a refund's return warehouse or its RETURN_INBOUND movements as "goods came back" use it for in-transit refunds instead:

* `refund-demand-netting.ts` (`loadNettedRefundLines`: allocation, coverage, shipment build, dispatch cap), `wms/pre-shipped.ts` and `wms/refund-remainder.ts` (both through `loadNettedRefundLines`), `fulfillment/external-fulfillment.ts` (`findExternalFulfillmentShortfall`): the proven units are the refund's "came back" budget; the rest nets as a cancellation as before. An in-transit refund never "owes a movement", so `accountingRetryRequired` on it no longer reads as "return still to be written".
* `cost-layers.ts` `getReturnedQtyForCostLayer`: only SHIPPED units proven back count (`loadProvenReturnedUnitsByRefundLine`, per refund line and COMPONENT product, in component units, so a kit refund line is matched through its components). The proof is handed out once across that line's shipment-source snapshot entries of the component in snapshot order, so one proven unit is never counted on two layers. Allocation-source entries (units that never shipped) count in full, unscaled, as before.
* With returns in transit OFF no refund carries the flag and every reader behaves exactly as before.

Quantity-aware rule (c) for a refund's own backorder release (`loggedWmsReturnUnitsAvailable`, `splitReturnedProductsByProof`): the parcel units the shared ledger (`lib/domain/inventory/return-parcel-ledger.ts`) assigned to that refund's own booking. A product is proven when the refund's own booking into a quarantine/RESTOCK-type warehouse proves it, or when the assigned parcel units cover the refund's returned quantity (a partly covered product is held whole: erring towards "not proven" only delays a backorder). The verdict is read under the order lock, as the arrival's restock is.

## Scanned returns (handheld scanner)

`POST /api/mobile/v1/returns` (docs/mobile-api.md) writes returns-inbox rows with connector `cambridge-scan` and restocks them at once with `restockWmsReturnInboxTx`, so everything above about arrivals, the parcel ledger and adoption holds for them; the Mintsoft screens and sync select connector `mintsoft` and never see them. The whole scan is one transaction, and a line a restock-at-once refund covers, wholly or partly, refuses it (`already_in_stock`): unlike the returns inbox, no row remains that an operator could close as Refunded only, so units of that product beyond the refunded ones are added by stock adjustment. The scanner's `returned` figure counts a unit once also where a refund booked it a second time (switch off, or an arrival covering only part of a refund); the stock itself is then counted twice and needs an adjustment.

## Booked arrivals (by hand)

Book arrival (`bookReturnArrival`, app/actions/returns-in-transit.ts; on the sales order and on Stock Control > Returns in transit; `stock_control.adjust`) is the same booking as a scanned return (`lib/domain/inventory/scanned-return-booking.ts`), with connector `manual-arrival` and external id `<requestKey>:<productId>:<reasonId>`. The warehouse must be an active returns-only warehouse of an active binding (`Returns go to`) or the goods-in warehouse, checked again on the server. The request key is one per opened dialog and is claimed like a scanner request id: a repeat is answered and books nothing, the same key with other content is refused. Units over what the order accounts for need a second confirmation that names each product and at least the extra quantity, and raise the `SCANNED_RETURN_EXTRA` task; units a refund already restocked are never booked again.

**Units already booked in elsewhere (scan, and Book arrival into goods-in).** Goods-in is where a transfer from a returns warehouse arrives. So when a booking there asks for more of a product than is still out, and returns-inbox restocks of the order booked units of it into OTHER warehouses, that many of the excess units are refused (`already_in_stock`) and no confirmation overrides it. It is judged by quantity, over all such arrivals of the order (transferred on, scrapped since or not: units carry no serial number), so a genuine further unit of such a product is added by stock adjustment. Arrivals into the booking's own warehouse are not counted, and with none elsewhere the confirmation of extras works as before.

The three ways on from a returns warehouse (scrap by stock adjustment, transfer to quarantine, transfer to the binding's warehouse with "Book only, no goods-in notice") are ordinary IMS stock movements; none of them touches the return document.
