# Scanner API (`/api/mobile/v1`)

The API the handheld scanner app uses. The app is built against these shapes: change them only together with the app.

## Switch, versioning, authentication

- The setting `mobile_api_enabled` (default off) turns the whole API on. While it is off every address answers `404`, with the one exception under [Repeating a write](#repeating-a-write).
- Every request sends `X-Api-Version: 1` (`426 unsupported_version` otherwise; `pair` checks it only when sent, and [`GET /app`](#app-update) does not check it).
- Every request except `pair` sends `Authorization: Bearer <device token>`. A missing, unknown, revoked or expired token is `401`; a pairing expires when unused for more than 30 days, or 365 days after pairing, and the device must pair again.
- A paired scanner acts with the Warehouse role (read-only for a Finance or Read-only user's scanner). After a PIN sign-in it acts with the operator's own current role, which may allow more or less than that (see [PIN sign-in](#pin-sign-in)).
- While the scanner's "Ask for a PIN" switch is on, receiving a purchase order, a write-off, a stock change, a barcode change, a return with `confirmExtra: true` and closing missing units (`SUPPLIER_REFUND` or `WRITTEN_OFF` on a short line) need a PIN sign-in (`403 pin_required`). While it is off, nothing does, and `POST /operator` is refused; the scanner then acts with the Warehouse role, so it cannot close units.
- API responses never contain costs, prices or customer data (the one exception to "no prices" is the order value in a [push notification](#push-notifications), which is not a response). Quantities are decimal strings in responses and numbers in requests (at least 0.0001). Times are ISO 8601.

## Errors

Every error has the body `{ "error": { "code": "...", "message": "..." } }`. A barcode conflict adds `error.owner`.

| Status | Code | Meaning |
|--------|------|---------|
| 400 | `invalid` | The request is not valid |
| 401 | `unauthorized` | Device token, pairing code or PIN not accepted |
| 403 | `pin_required`, `forbidden` | Sign in with the PIN; or the role may not do this |
| 404 | `not_found` | No such thing, or the API is off |
| 409 | `conflict` | The `requestId` was already used for a different request; or the barcode belongs to another product |
| 409 | `changed` | `POST /pos/lines/:poLineId/short`: the short quantity is another one now (for a closing: `qtyMissing` is another figure now, or more was asked than is missing); fetch `GET /pos/incomplete` again. Nothing was done |
| 409 | `changed` | Parcel writes: what was shown is no longer so; fetch `GET /parcel` again. Nothing was done, unless the answer carries `saved: true`: then this `requestId`'s line save was applied earlier and the figure has changed since |
| 409 | `pin_not_required` | PIN sign-in on a scanner that does not ask for one |
| 422 | `already_in_stock` | `POST /returns` only: units are already booked back into stock (by a refund, or by an arrival into another warehouse). Nothing was booked |
| 422 | `not_on_order` | `POST /returns` only: not on the order, or more than is still out. Nothing was booked; `confirmExtra: true` books it |
| 422 | `refused` | The IMS refused; `message` is its own text. Nothing was booked |
| 426 | `unsupported_version` | Wrong or missing `X-Api-Version` |
| 429 | `rate_limited` | Too many attempts |
| 500 | `server_error` | Something failed. Repeat the same request with the same `requestId` |

## Repeating a write

A stock write (`POST /moves`, `POST /pos/:id/receive`, `POST /transfers/:id/receive`, `POST /pos/lines/:poLineId/short`, `POST /supplier-returns`, `POST /counts`, `PUT /counts/:id/lines/:productId`, `POST /adjustments`, `POST /quarantine/holds`, `POST /returns`, and the three parcel writes) carries a client-generated UUID `requestId`, echoed in the reply. `200` is sent only after the booking has committed.

If the reply is lost, send the same body again, with the same `requestId`. A request that already committed answers success again, and books nothing more (the one exception is a parcel line save whose figure has changed since: `409 changed` with `saved: true`, below). This answer comes before every refusal that depends on state: a completed order, no outstanding quantity, no free stock, an expired PIN sign-in, the role, or the API having been switched off. Only the version header and the device token are checked first. The same `requestId` with different content is `409 conflict`.

A repeated move, write-off, receipt or stock change also finishes the follow-up work (releasing or allocating reservations, queuing the store stock sync) in case the first call stopped after booking. It works on current stock and books and logs nothing again. While the API is switched off, or for a receipt, write-off, stock change or confirmed extra return while a needed PIN sign-in is missing or expired, the repeat answers success and does none of that work; the scheduled reallocation sweep and daily stock reconcile are what catch it up.

A repeated `POST /transfers/:id/receive` must name the same transfer, lines and quantities (the order of the lines is free). It answers success whatever the transfer's status, the destination or the role are by then, also for the receipt that completed the transfer; `complete` is the state of the transfer now, so it may be `true` where the first answer was `false`. It finishes the follow-up work (allocating backorders, queuing the store stock sync) except while the API is switched off.

A repeated `POST /pos/lines/:poLineId/short` must name the same line, `qty`, `resolution` and `note` (an empty note and no note are the same). It answers success also after the quantity has changed or the note has been replaced, and writes nothing. `qtyMissing` is not compared. A repeated closing (`SUPPLIER_REFUND`, `WRITTEN_OFF`) gives the first answer again, with the same `closing`; only `closing.undone` is `true` once the closing has been undone on the order page. A closing made on the order page is never a repeat of a scanner request.

A repeated `POST /supplier-returns` must name the same `poLineId`, `warehouseId`, `qty`, `outcome`, `reasonId` and `note` (an empty note and no note are the same); it answers the first `reference`, also when the order has ended since, and queues the store stock sync again (and releases reservations left uncovered) unless writes are refused just then. The reason may have been renamed or set inactive since.

A repeated write-off must name the same `reasonId` as the booking; the reason may have been renamed, edited or removed since. The booked reason id is kept in the Activity log, so once that entry has been removed by log retention (30 days by default) the repeat answers `409 conflict` and books nothing.

A repeated `POST /adjustments` must name the same product, warehouse, `fromQty`, `toQty` and `reasonId` (another pair with the same difference is `409`); it answers the booked `toQty`, whatever on-hand is by then. The two figures and the reason are kept in the Activity log, with the same retention limit as a write-off. One `requestId` cannot be both a write-off and a stock change.

A repeated `POST /counts` answers with the count it made (its current `lines` and `counted`), and never makes a second one. A repeated line save answers the same `qty` and `matches` and changes nothing, also when a newer figure was saved since and when the count has been posted or cancelled.

A repeated `POST /quarantine/holds` must name the same `productId`, `qty` and `reason`; it answers the hold it placed, also when that has ended since. It does no follow-up work.

A repeated `POST /returns` must name the same `orderId`, `rma` and lines (products, quantities, `reasonId`s; `confirmExtra` is not compared); it answers the same lines, books nothing and queues the store stock sync again unless writes are refused just then.

A repeated `POST /parcel/dispatch` must name the same `parcelId`, lines, `carrier` and `trackingNumber`; it answers the same `reference` with the present state of the notice, moves nothing and never starts a notice. A repeated `PUT /parcel/lines/:productId` must name the same product, `qty` and `expectedQty`. It writes nothing: it answers success while the parcel it saved still holds `qty` for that product (also when that parcel has since been sent or cancelled), and `409 changed` with `saved: true` ("Your change was saved, but the parcel has changed since. Look again.") once it does not (a later save, or an edit in the IMS). A notice retry is not remembered by `requestId`: see [Parcel to the 3PL](#parcel-to-the-3pl).

A repeated receipt answers `warnings: []`; the warnings of the first call are not stored. `PUT /products/:id/barcode` succeeds again while the product carries that barcode.

## Endpoints

| Method and path | Request | Response |
|---|---|---|
| `POST /pair` | `{ code, deviceName }` | `201 { token, deviceId, deviceName, apiVersion }` |
| `GET /operator` | | `{ operators: [{ id, name }] }` |
| `POST /operator` | `{ pin, userId? }` | `{ operator: { name, role, expiresAt } }` |
| `DELETE /operator` | | `204` |
| `GET /meta` | | `Meta` |
| `GET /app` | | the newest scanner app (APK), see [App update](#app-update) |
| `GET /lookup?code=` | | `{ matchedBy: "barcode" \| "sku" \| "mpn" \| null, matches: ProductCard[] }` (no match: empty list) |
| `GET /products/changes?since=&cursor=` | both optional | `{ items: CatalogueItem[], nextCursor: string \| null, syncedAt }`, 500 a page |
| `GET /products/:id` | | `ProductCard` |
| `PUT /products/:id/barcode` | `{ barcode, moveFromProductId?, requestId? }` | `{ barcode, warning?, requestId? }` |
| `GET /goods-in` | | `{ warehouse: { id, code, name } \| null, items: GoodsInItem[] }` |
| `POST /moves` | `{ requestId, productId, qty, fromWarehouseId, toWarehouseId }` | `{ requestId, reference, replayed }` |
| `POST /moves` | `{ requestId, scrap: true, productId, qty, fromWarehouseId, reasonId, note? }` | `{ requestId, replayed }`; a `reasonId` that is inactive or only adds stock is `422 refused`, and so is a `fromWarehouseId` that is not active or is run by an external warehouse system, including a returns warehouse of its binding (a `requestId` already booked still replays) |
| `GET /pos/expected` | | `{ items: ExpectedPo[] }`: goods orders sent, shipped or partly received, into warehouses the IMS runs itself; earliest expected first, undated last |
| `GET /pos/:id` | | `PoForReceipt` |
| `POST /pos/:id/receive` | `{ requestId, lines: [{ poLineId, qty }] }` | `{ requestId, warnings: string[] }`, always into the order's own destination warehouse; `403 pin_required` without a PIN sign-in while the scanner asks for one |
| `GET /transfers/expected` | | `{ items: ExpectedTransfer[] }`, see [Receiving a transfer](#receiving-a-transfer) |
| `GET /transfers/:id` | | `TransferForReceipt` |
| `POST /transfers/:id/receive` | `{ requestId, lines: [{ lineId, qty }] }` | `{ requestId, complete: boolean }` |
| `GET /pos/incomplete` | | `{ items: ShortLine[] }`, see [Incomplete orders](#incomplete-orders) |
| `POST /pos/lines/:poLineId/short` | `{ requestId, qty, resolution, qtyMissing?, note? }` | `{ requestId, closing? }`, see [Incomplete orders](#incomplete-orders) |
| `GET /supplier-returns/sources?productId=&warehouseId=` | | `{ items: SupplierReturnSource[] }`, see [Returning to the supplier](#returning-to-the-supplier) |
| `POST /supplier-returns` | `{ requestId, poLineId, warehouseId, qty, outcome, reasonId, note? }` | `{ requestId, reference }` |
| `POST /adjustments` | `{ requestId, productId, warehouseId, fromQty, toQty, reasonId }` | `{ requestId, qty, replayed }`, see [Changing a product's stock](#changing-a-products-stock) |
| `GET /push` | | `PushState`, see [Push notifications](#push-notifications) |
| `PUT /push` | `{ fid?, on?: { [typeId]: boolean } }` | `PushState` |
| `POST /push/test` | | `{ sent: true }` |
| `GET /quarantine` | | `{ warehouse: { id, code, name } \| null, items: QuarantineItem[] }`, see [Quarantine](#quarantine) |
| `POST /quarantine/holds` | `{ requestId, productId, qty, reason }` | `{ requestId, hold: QuarantineHold }` |
| `DELETE /quarantine/holds/:id` | | `204` |
| `GET /returns/order?rma=` | | `ReturnOrder`, see [Returns](#returns) |
| `POST /returns` | `{ requestId, orderId, rma, lines: [{ productId, qty, reasonId }], confirmExtra? }` | `{ requestId, lines: [{ productId, qty }] }` |
| `GET /counts` | | `{ rollingSize, warehouses: CountWarehouse[], open: CountSummary[] }` |
| `POST /counts` | `{ requestId, warehouseId, kind: "ROLLING" \| "WHOLE" \| "CHOSEN" }` | `{ requestId, count: CountSummary }` |
| `GET /counts/:id` | | `CountDetail` |
| `PUT /counts/:id/lines/:productId` | `{ requestId, qty }` | `{ requestId, qty, matches: boolean }` |
| `GET /parcel` | | `ParcelView`, see [Parcel to the 3PL](#parcel-to-the-3pl) |
| `PUT /parcel/lines/:productId` | `{ requestId, qty, expectedQty }` | `{ requestId, qty }` |
| `POST /parcel/dispatch` | `{ requestId, parcelId, lines: [{ productId, qty }], carrier?, trackingNumber? }` | `{ requestId, reference, notice, message }` |
| `POST /parcel/:id/notice` | `{ requestId }` | `{ requestId, notice, message }` |

A kit holds no stock. Its `stock` lists each warehouse that counts towards sales (active, available for sale) where its parts allow at least one whole kit, with `qty` `"0"` (on hand) and `available` the number of whole kits. Never read a kit's `available` as units on a shelf.

`lookup` searches barcode, then SKU, then MPN, and returns the first kind that matches. A 12-digit UPC-A code and its 13-digit EAN-13 form are the same barcode.

`products/changes` without `since` returns the whole catalogue, archived products included (`active: false`). Keep the `syncedAt` of the first page and send it as the next `since`; a product may come twice. Deleted products are not reported.

`syncedAt` goes back to the start of the oldest database transaction still open when the page was read, and at least 5 seconds, so a change that commits late is sent next time. While another database role has a session on the IMS database, whose transaction start PostgreSQL does not show, it goes back at least 15 minutes. Such a role's transaction that stays open longer than that while changing products could still be missed.

`GET /pos/:id` and `POST /pos/:id/receive` refuse (`422 refused`) an order whose destination is a warehouse run by an external warehouse system; `GET /pos/expected` leaves such orders out. A receipt already committed is still acknowledged.

## Receiving a transfer

`GET /meta` has `transfers: boolean`: `true` when the role may transfer stock (`stock_control.transfer`, which the Warehouse role has). A server without this field has no `/transfers` routes. All three need that permission (`403 forbidden`) and no PIN sign-in: stock only changes place. No response carries a cost or price.

- `GET /transfers/expected` lists transfers with status `IN_TRANSIT`, at least one line outstanding, and a destination that is active and not run by a 3PL (neither a binding's warehouse nor its returns warehouse). The source may be a 3PL warehouse (a returns warehouse such as RXT2). Oldest dispatch first, undated last. `linesOpen` counts the lines with something outstanding.
- `GET /transfers/:id` answers `404 not_found` for an unknown id, and `422 refused` for a destination that is 3PL-run or not active, or a transfer that is not `IN_TRANSIT`. `lines` are all lines of the transfer, by SKU, including those with `qtyOutstanding` `"0"`. `name` and `sku` are as stored on the transfer; `barcode` and `imageUrl` may be `null`.
- `qtySent` is what was dispatched. `qtyOutstanding` is what has not arrived by any route (a receipt on either side, or units the warehouse connector booked in), cut to 4 decimals.
- `POST /transfers/:id/receive` books into the transfer's own destination, in one transaction for all lines; what did not arrive stays in transit, except that a remainder of at most 0.0001 on a line counts as arrived: once no line has more than that left, the transfer is received (`complete: true`). 1 to 200 lines (send more in further calls), each `lineId` once, `qty` at least 0.0001 with at most 4 decimals, else `400 invalid`.
- It is the transfers page's partial receipt with one difference: if any line is above what is outstanding when the booking is made, also because someone else received it a moment earlier, the answer is `422 refused` and nothing is booked. The message names the lines. (The page reduces the figure and says so.) Fetch `GET /transfers/:id` again.
- `422 refused` also: a line that is not on the transfer, a transfer that is not `IN_TRANSIT`, a destination that is 3PL-run or not active. `404 not_found`: unknown transfer.
- Receiving cannot be undone on the scanner. A transfer that was partly received can no longer be cancelled.

## Incomplete orders

`GET /meta` has `shortResolutions: ("COMING_LATER" | "SUPPLIER_REFUND" | "WRITTEN_OFF")[]`: what can be chosen for a short line. Show only what is listed. It is `[]` unless the role may receive purchase orders (`purchasing.receive`, which the Warehouse role has); then it has `"COMING_LATER"`. It also has `"SUPPLIER_REFUND"` when the role may create purchase orders too (`purchasing.create`: Admin and Manager, after their PIN sign-in), and `"WRITTEN_OFF"` when in addition a usable write-off reason is set in the IMS (Settings > Inventory). So read `/meta` again after a PIN sign-in. A server without this field has neither route.

`GET /meta` also has `shortClosing: boolean`: `true` when this server can close missing units and "Ask for a PIN" is on for this scanner, whoever is signed in. It says that closing can be offered; `shortResolutions` says what the person signed in now may choose. When it is `true` and nobody is signed in, ask for the PIN and read `/meta` again. `false` or absent: do not offer closing.

`GET /pos/incomplete` needs the permission `purchasing`. It lists the lines with something outstanding on goods orders with status partly received (`PARTIALLY_RECEIVED`) into an active warehouse the IMS runs itself. Orders into a 3PL-run warehouse are not listed, and an order from which nothing has arrived is in `GET /pos/expected` only. Billed or not makes no difference. No cost or price.

- One item per line. The order with the oldest last receipt comes first, one without a receipt last; the lines of an order are in its own line order.
- `qtyShort` is the outstanding quantity, as `qtyOutstanding` in `GET /pos/:id` (cut to 4 decimals; a line with 0.0001 or less is not listed). It is not always `qtyOrdered - qtyReceived`: `qtyReceived` is what is booked as received on the line, and units a warehouse connector brought in another way are not in it, while `qtyShort` allows for them.
- `qtyAwaitingReplacement` (decimal string) is the part of `qtyShort` that is returned goods the supplier still has to send again; `"0"` when there are none. `GET /pos/:id` lines carry the same field beside `qtyOutstanding`. A replacement can be outstanding on an order whose lines were all received before.
- `since` is the last receipt on the order, `null` when there is none.
- `name` is the line's own description where it has one, else the product's name, as in `GET /pos/:id`.
- `comingLater` is the newest note on the line, or `null`. `note` may be `null`. `qty` (decimal string) is the quantity that was short when the note was written; after a part receipt it can be more than `qtyShort`.

### What can be done with a short line

`POST /pos/lines/:poLineId/short` takes `requestId`, `qty` (at least 0.0001, at most 4 decimals), `resolution`, `qtyMissing` (closings only, below), and an optional `note` (plain text, at most 500 characters after trimming; empty or `null` means none). Anything else is `400 invalid`. No answer or refusal carries a cost or price.

| `resolution` | What it does | Needs | Answer |
|---|---|---|---|
| `COMING_LATER` | A note. It closes nothing, moves no stock and posts nothing | `purchasing.receive`, no PIN | `{ requestId }` |
| `SUPPLIER_REFUND` | Closes `qty` units: they are no longer waited for, and the supplier is to credit those it billed | PIN sign-in, `purchasing.receive` and `purchasing.create` | `{ requestId, closing }` |
| `WRITTEN_OFF` | Closes `qty` units: they are no longer waited for, and the goods value of those billed is written off | as above, and a write-off reason | `{ requestId, closing }` |

Request and answer:

```json
{ "requestId": "7b0f9a4e-5c2d-4a1b-9e57-0f4f3c2a1d10", "resolution": "SUPPLIER_REFUND", "qty": 2, "qtyMissing": 4, "note": "Box was short" }
```

```json
{
  "requestId": "7b0f9a4e-5c2d-4a1b-9e57-0f4f3c2a1d10",
  "closing": { "id": "cm5xyz", "resolution": "SUPPLIER_REFUND", "qty": "2", "billedQty": "2", "creditNoteDrafted": true, "undone": false }
}
```

**Coming later.**

- `qty` must equal the line's short quantity at that moment, else `409 changed` (also when nothing is outstanding any more).
- `422 refused`: an order that is not partly received, or a destination that is 3PL-run or not active. A closed or cancelled order has nothing outstanding, so it answers `409 changed`, not `422`.
- A later note replaces the one shown; the earlier ones are kept. A note is hidden once as many more units have landed on the line as were short when it was written (by any route, units a warehouse connector booked in included), also if the line is raised afterwards, and while nothing is outstanding. A receipt of only some of them leaves it. The IMS shows it, with its quantity, date and author, on the order's line.

**Closing units** (`SUPPLIER_REFUND`, `WRITTEN_OFF`) is the order page's **Close missing units**: see [Close missing units of one line](../help-docs/purchasing.md).

- `qty` may be part of what is missing. What can be closed is `qtyShort` less `qtyAwaitingReplacement`: a replacement the supplier owes cannot be closed. More than that is `409 changed`.
- `qtyMissing` is required (`400 invalid` without it): the closable quantity the screen showed when the person chose, that is `qtyShort - qtyAwaitingReplacement` of that line from `GET /pos/incomplete`. Work it out in decimals, or round the result to 4 places: both fields have at most 4, so the difference is exact, and a number with more decimals is `400`. If the line now has another closable quantity (someone closed or received some), the answer is `409 changed` and nothing is done: fetch the list again. This stops the same units being closed twice, by two people or by a second send under a new `requestId`. It is not compared on a repeat: the same `requestId` still gets the first answer. `COMING_LATER` does not need it and ignores it.
- In the answer, `qty` and `billedQty` are decimal strings. `billedQty` is how many of the closed units the supplier had billed; units it had not billed are closed first. `creditNoteDrafted` says whether a draft supplier credit note was made when the units were closed. With `SUPPLIER_REFUND`, `billedQty` above 0 and `creditNoteDrafted: false`, the order page shows the units as waiting for a credit note.
- The scanner cannot ask, as the page does, whether a credit note already on the order is for these units. So while the order has a supplier credit note entered by hand, linked to no closed units, on a bill that carries the closed line or on no bill, a refund is saved **without** a draft (`creditNoteDrafted: false`; a person links or drafts it on the order page), and a write-off of billed units is `422 refused` (close them on the page). No draft is made either when the bill's credit notes already cover it.
- When nothing more is missing on the order it becomes Received. A line with nothing left to come is no longer in `GET /pos/incomplete`.
- There is no undo on the scanner: it is on the order page.

| Status | Code | When |
|---|---|---|
| 200 | | saved, or the same request repeated |
| 401 / 403 | `unauthorized` / `pin_required`, `forbidden` | no device token; no PIN sign-in or the role may not do this |
| 404 | `not_found` | unknown line |
| 409 | `changed` | `qtyMissing` is not what can be closed now, or `qty` is more than that (someone else closed or received units a moment before) |
| 409 | `conflict` | the `requestId` was used for something else |
| 422 | `refused` | the order is not a partly received goods order (also one that has become Received); no usable write-off reason; destination run by a 3PL or not active; a live ASN on the order, or warehouse stock not yet booked into it; a bill of the line is being deleted; the write-off journal cannot be queued; a supplier credit note on the order stops a write-off |
| 500 | `server_error` | nothing, or everything, was saved: repeat with the same `requestId` |

## Returning to the supplier

`GET /meta` has `supplierReturnOutcomes: ('CREDIT' | 'REPLACEMENT')[]` (what can be asked of the supplier; empty = off, show only what is listed) and `supplierReturnReasons: { id, name }[]` (the active reasons, in their order, from Settings > Inventory). They are `["CREDIT", "REPLACEMENT"]` and the reasons when the role may receive purchase orders (`purchasing.receive`, which the Warehouse role has) and at least one reason is active, else both `[]`. A server without these fields has neither route. No response carries a cost, a price or customer data.

- Both routes need `purchasing.receive` (`403 forbidden`). `warehouseId` is the goods-in warehouse or the quarantine warehouse the IMS runs itself; any other is `422 refused`.
- `GET /supplier-returns/sources` needs no PIN. It lists the purchase order lines the product can be returned from, out of that warehouse, newest receipt first. `returnable` (decimal string, at most 4 decimals) is the smallest of: received minus returned on the line; on hand minus reserved minus open quarantine holds in that warehouse; and the stock there that is still attributable to the line. A line with nothing is left out, and so are orders that are cancelled, closed or fully returned. Stock without a purchase order (opening stock, adjustments) gives an empty list. The IMS moves and consumes the oldest stock first, so with several orders in stock the order shown need not be the one on the parcel: let the operator choose by the supplier's paperwork.
- `POST /supplier-returns` needs a PIN sign-in while the scanner asks for one (`403 pin_required`). Body: `requestId`, `poLineId`, `warehouseId`, `qty` (at least 0.0001, at most 4 decimals), `outcome`, `reasonId`, and an optional `note` (plain text, at most 500 characters after trimming). Anything else is `400 invalid`.
- The same limits are applied again inside the booking: `422 refused` when the quantity is no longer returnable. It never releases stock reserved for orders and never takes held stock (end the hold first). `422 refused` also: a reason that is not active, an order in a status that takes no returns. `404 not_found`: unknown line.
- `outcome` `CREDIT` asks the supplier to credit the goods. `outcome` `REPLACEMENT` asks for them to be sent again: the order line reopens, the order stays open until they arrive, no supplier credit note is made, and they are received like any other goods on the order, at the value they left at.
- It books the purchase order page's return: the stock leaves when this is booked (not when the parcel is posted), for a credit, a draft supplier credit note is made where the IMS can work one out (otherwise Finance enters it), and `reference` is the return's. The reason's name and the note are kept on the return, and the reason's name goes into the credit note's reason.
- A scanner return cannot be undone.

## App update

- `GET /meta` has `app: { version, size } | null`: the newest scanner app on this server (the one Settings > Scanners offers), `size` in bytes. `null` when there is none, or the folder cannot be read. A server without this field offers no updates.
- `GET /app` answers that file (`application/vnd.android.package-archive`, with `Content-Length`). `HEAD` answers the headers only.
- It needs the device token like every other request (`401 unauthorized`) and no PIN sign-in. It answers `404 not_found` when there is no file, and while the API is off.
- It **ignores `X-Api-Version`**: an app the server has become too new for is refused `GET /meta` with `426 unsupported_version`, and can still download its successor.

## Returns

A customer return, booked by its RMA number into the goods-in warehouse. Both addresses need the permission `purchasing.receive` (`403 forbidden`) and no PIN sign-in. A `POST` with `confirmExtra: true` adds stock that was never on the order, so it is guarded like a stock change: it also needs `stock_control.adjust` (`403 forbidden`) and, while the scanner asks for one, a PIN sign-in (`403 pin_required`). No response carries a name, address or price, no refund is made and no customer is told.

- `GET /meta` has `returns: true` only when a goods-in warehouse is set, at least one return reason is active, an adjustment reason for scanned returns and booked arrivals is set (Settings > Inventory > Goods-in warehouse; active, able to add stock, with a GL account) and the IMS setting `return_condition_check_enabled` is off. `POST /returns` answers `422 refused` in the same cases. `returnReasons` are the active return reasons in their order.
- `GET /returns/order?rma=`: `RMA184914`, `rma 184914`, `rma-184914` and `184914` name the same shop order: the storefront's order number where an order has one, else the IMS order number. `404 not_found` when there is none; `422 refused` when more than one order has the number, or when the order never shipped anything.
- `lines` are the products that left (a kit's components, never the kit), from the shipments; an order marked shipped with no shipment record uses its order lines. `returned` is what is already booked back into stock, each unit once, whether by a returns inbox, this scanner or a refund; `restockedByRefund` is what a refund booked back itself.
- `POST /returns` also answers `422 refused` when more than one order has the order's shop number by then; a request that already booked is still acknowledged.
- `POST /returns` books everything in one transaction: per product and reason one returns-inbox row (connector `cambridge-scan`, external id `<requestId>:<productId>:<reasonId>`, reference = `rma` as sent) restocked into goods-in by the returns inbox's own booking. It receives an open return expectation of a refund first; a later refund adopts it. A product may be listed once per reason; lines with the same product and reason are added up. What is still out and what a refund restocked are judged on each product's sum, and the reply has one line per product. A repeat matches per product and reason, in any order. `confirmExtra` defaults to false. A refused request leaves nothing behind, so the corrected list can go under a new `requestId`. `rma` must be the number of `orderId`. `qty` has at most 4 decimals.
- `422 already_in_stock`: a refund already restocked units of a line, wholly or in part. `confirmExtra` does not override it, and no line is booked. The app can see it beforehand in `restockedByRefund`. Units beyond the refunded ones cannot be booked from the scanner; add them in the IMS with a stock adjustment. The same code answers when the excess over what is still out is explained by arrivals of this order already booked into ANOTHER warehouse (a returns warehouse, say): `message` names that warehouse and says to receive the stock transfer instead. It is judged by quantity; `confirmExtra` does not override it.
- `422 not_on_order`: a product not on the order, or a quantity above shipped less returned; `message` says by how much. With `confirmExtra: true` it is booked at average cost and raises a task on Sync > Exceptions ("Returns to check").
- `422 refused` also: a refund that is held (its value or journal is not ready), a product with no unit cost, an inactive return reason, a kit or other product that holds no stock. One such line stops all; leave it out to book the rest.

```ts
type ReturnOrder = {
  orderId: string; orderNumber: string; orderedAt: string; status: string
  lines: { productId: string; sku: string; name: string; barcode: string | null; imageUrl: string | null
           shipped: string; returned: string; restockedByRefund: string }[]  // one per product, by SKU
  refunded: boolean
}
```

## Stock counts

`GET /meta` has `stockCounts: true` when the server has these endpoints. All four need the permission `stock_control.adjust` (the Warehouse role has it; `403 forbidden` otherwise) and no PIN sign-in. They are the IMS's own stock counts, the ones on the Stock Counts page.

**Blind.** No response and no refusal carries an expected quantity, a variance, a cost or a value. The only thing said about stock on hand is `matches`.

- `warehouses` are the active warehouses the IMS runs itself (none with an active external warehouse binding, its returns warehouse included). `open` holds their `DRAFT` and `IN_PROGRESS` counts, newest first, including counts made on the IMS page (a prepared one is `CHOSEN`). A count of any other warehouse is `422 refused` on `GET /counts/:id` and on a save.
- `POST /counts`: `422 refused` when the warehouse is not one of `warehouses`, or there is nothing to count. `ROLLING` takes `rollingSize` products with stock there (never counted in that warehouse first, then longest ago, then by SKU; "counted" means on a posted count), leaving out products on another open count of the warehouse; starts in one warehouse run one at a time. `WHOLE` takes every stocked product that is not archived. `CHOSEN` starts empty.
- `PUT /counts/:id/lines/:productId`: `qty` is from 0 to 10,000,000, kept to 4 decimals. It **sets** the figure. A product not on the count is added (`422 refused` if it is archived, a kit, a parent of variants or a non-inventory item; `404` if it does not exist). In the same transaction, under the stock lock, the line is compared with stock on hand and stamped; `matches` says whether they are equal. A new `requestId` always compares again, also with an unchanged figure. A posted or cancelled count is `422 refused`; an unknown count `404`. No stock is booked.
- In a response `qty` is a decimal string.

## Quarantine

`GET /meta` has `quarantine: { id, code, name } | null`: the single active warehouse of type quarantine that no active external warehouse binding uses, neither as its warehouse nor as its returns warehouse. `null` when there is none or more than one.

- `GET /quarantine` needs the permission `stock_control`; placing and ending a hold need `stock_control.adjust` (the Warehouse role has both). No PIN sign-in. With `quarantine` null it answers `{ warehouse: null, items: [] }`.
- `items` are the products with stock on hand there, and any with an open hold there (also with nothing left on hand, so that the hold can be ended). Oldest `since` first, `null` last, then by SKU.
- `since` is when on-hand there last rose from nothing, worked out from the stock movements. `null` when nothing is on hand, or when they do not say: stock that came without a movement, or whose older movements have been removed by data retention.
- `available` = on hand - reserved - open holds, never below 0. `holds` are the open ones, oldest first.
- A hold always has `id`, `qty`, `reason`, `at` (ISO 8601) and `by`, in the list and in the answers of `POST /quarantine/holds`, repeats included. `by` is the name of whoever placed it, and `""` when that user no longer exists.
- `POST /quarantine/holds`: `qty` at least 0.0001, kept to 4 decimals; `reason` 1 to 200 characters after trimming. `422 refused` when `qty` is more than `available` or there is no quarantine warehouse; `404` for an unknown product.
- `DELETE /quarantine/holds/:id` ends the hold (it is kept as history) and answers `204`, also when it is already ended or unknown.

**What a hold limits.** A hold reserves nothing, and counts only while its warehouse is of type quarantine. A `POST /moves` out of the warehouse, a move or a write-off, is `422 refused` when `qty` is more than on hand - reserved - open holds. The check is made in the booking transaction, under the stock lock that placing a hold takes. A repeat of a move already booked answers as before, whatever is on hold. Nothing else is limited: not the IMS web pages, not transfers or orders, and not `POST /adjustments`. After such a change the holds stay and `available` is 0.

## Parcel to the 3PL

Stock sent from the Restock warehouse to the 3PL. A parcel is an ordinary IMS stock transfer marked as a scanner parcel; there is at most one open parcel per pair of warehouses. Drafts made in the IMS pages are never picked up. All four addresses need the permission `stock_control.transfer` (`403 forbidden`; the Warehouse role has it) and no PIN sign-in. No response carries a cost, price or customer data.

`GET /meta` has `parcel: { from, to } | null`. It is `null` when the role may not transfer; when there is not exactly one active Restock warehouse that the IMS runs itself, or not exactly one connected 3PL warehouse of the active connector; or when this IMS would not send a goods-in notice (connector off or without the capability, writes to it not permitted or held, public app URL or webhook secret missing). While it is `null`, `GET /parcel` answers `{ parcel: null, stock: [], sent }` and `PUT` and dispatch are `422 refused` "Sending parcels to the 3PL is not available on this IMS.".

- `parcel` is the open parcel's `lines`, or `null` while it has none.
- `stock` lists, by SKU, the products with more on hand in Restock than is in the parcel. `qty` is on hand; `available` is on hand - reserved - in the parcel, never below 0.
- `sent` holds the last 5 dispatched scanner parcels (in transit or received), and every older one still in transit without a confirmed notice, newest first. `message` is `null` when `notice` is `SENT`.
- `notice` is `SENT` only when the IMS holds a notice the 3PL has confirmed. `MISSING` means **not confirmed**: the 3PL may or may not have it. Show it as "Notice not confirmed".

**`PUT /parcel/lines/:productId`** sets the product's new total in the parcel (0 takes it out). `expectedQty` is the figure the operator was shown. In this order: this `requestId` has saved the line already: see [Repeating a write](#repeating-a-write), nothing written; the parcel does not hold `expectedQty`: `409 changed`, also when it holds `qty` (two scanners that each added a unit both send the same new total); it holds `qty` already (`qty` equal to `expectedQty`): `200`, the figure stays; otherwise it is set. The first line makes the draft. 

**After a lost answer** the app must repeat the request with the **same** `requestId` and the same content, not send the scan as a new save. A new `requestId` with the old `expectedQty` is `409 changed` although the first save may have gone through, so asking the operator to scan again would count one unit too many. The app does this from 0.5.5; an older app should reload the parcel and have the units in the box counted.

A repeat's `200` is about the parcel the save went to, which need not be the one open now (it may have been sent or cancelled, and a new one started). After it, the app reloads `GET /parcel` and does not copy the repeat's `qty` into what it shows. A refused save is not remembered: after a `409` the app drops that `requestId` and uses a new one for the next save.

A removal (`qty` 0) is repeated like any other save: the same `requestId` answers `200` while the product is still out of that parcel. A `PUT` with `qty` and `expectedQty` 0 while there is no open parcel writes and remembers nothing.

Refusals:

- `400 invalid`: a negative figure or a malformed body.
- `404 not_found`: unknown product.
- `409 changed`: the parcel does not hold `expectedQty`; or, with `saved: true`, a repeat of an applied save finds another figure. Fetch `GET /parcel` again.
- `409 conflict`: the `requestId` saved another product or other figures, or was used for another kind of write.
- `422 refused`: a fraction ("The 3PL takes whole units only."); and, only when putting more in: an archived product, a product not linked to a 3PL product (named), or less free in Restock than `qty` (named). Taking units out is always allowed.

**`POST /parcel/dispatch`** sends the parcel as shown: it dispatches the transfer and then asks for the goods-in notice (one parcel; the carrier as sent). `lines` must be every product of the parcel with its total. `carrier` at most 60 and `trackingNumber` at most 100 characters after trimming; empty means none. Once the stock has left the answer is `200`, also when the notice failed (`notice: "MISSING"` with `message`). Refusals, after each of which nothing has moved:

- `400 invalid`: no lines, a quantity not above 0, or a text too long.
- `404 not_found`: no transfer with that `parcelId`.
- `409 changed`: the parcel is not the open draft any more (sent, cancelled or altered in the IMS), or `lines` differ from it.
- `409 conflict`: the `requestId` was used for other content or another kind of write.
- `422 refused`: the parcel is empty; it is set to "Book only, no goods-in notice" in the IMS; a fraction (entered in the IMS pages); a product not linked to a 3PL product; less on hand in Restock than the parcel holds; a unit reserved for an order (release it in the IMS first; the scanner releases nothing); and any refusal of the transfer dispatch itself, with its text.

**`POST /parcel/:id/notice`** tries a missing notice again. A confirmed one answers `SENT` and sends nothing. Otherwise `200` with `MISSING` and `message` when the IMS may not send just now, the 3PL refuses, or an attempt is running or did not finish; a parcel not yet sent answers `MISSING` "This parcel has not been sent yet.". `404 not_found` for a transfer that is not a scanner parcel. A notice is never sent twice: every attempt first looks for an earlier one at the 3PL.

## Changing a product's stock

`POST /adjustments` sets one product's stock in one warehouse to a new figure, booked at once as an ordinary IMS stock adjustment of `toQty - fromQty` (activity log, accounting and store sync as for one made in the IMS). It needs the permission `stock_control.adjust` (`403 forbidden`) and, while the scanner asks for one, a PIN sign-in (`403 pin_required`).

- `GET /meta` has `stockWarehouses` (the same list as `GET /counts` `warehouses`: active, run by the IMS itself) and `adjustReasons` (the active reasons; `effect` says which way each may move stock). Both are `[]` when the role lacks the permission.
- `fromQty` is the on-hand figure the app showed and `toQty` the new one: 0 to 10,000,000, at most 4 decimals (`400 invalid` otherwise).
- It books only while on-hand, read under the stock lock, still equals `fromQty` (no stock record counts as 0). Otherwise `422 refused`, for example "RESTOCK has 4 now, not 5. Look again.", and nothing is booked.
- `qty` in the reply is on-hand right after the booking (`toQty`), as a decimal string.
- `422 refused` also: a warehouse not in `stockWarehouses`; `toQty` equal to `fromQty`; a reason that is inactive or does not fit the direction; a kit, a parent of variants or a non-inventory item; and the IMS's own refusals, such as stock reserved for orders (unless the IMS setting that releases reservations is on: then the newest ones are released) or an addition with no cost to default to. An unknown product is `404`.
- No cost is asked or returned: the IMS uses its default cost.

## Push notifications

Off by default. `GET /meta` has `push: true` when the API is on, **Send notifications** is on in Settings > Scanners and the sending key (the server's `FCM_SERVICE_ACCOUNT_JSON`) can be read. Otherwise the three addresses answer `422 refused`. They need the device token and no PIN sign-in.

```ts
type PushState = {
  registered: boolean  // the IMS holds an address for this scanner; the address itself is never returned
  types: { id: string; name: string; hint: string; on: boolean }[]
}
```

- The types, in order, are `NEW_ORDER`, `OPEN_ACTION`, `PO_BOOKED_IN` and `RETURN_REQUEST`; only those the person who paired the scanner may see are listed. All are off at first.
- `PUT /push` changes only what it names, so it can be repeated. An unknown type id is `422 refused` and nothing changes. `fid` is the Firebase Installation ID, an opaque string of at most 4096 characters (Google has deprecated registration tokens; they do not work here); one held by another device record moves to this one. Sending the same one again is normal. A type receives only what happens after it was switched on.
- `POST /push/test` sends a `TEST` message at once. `422 refused` says in plain words why not; `429` after 5 in a minute.

**The message** is FCM HTTP v1, `data` only (no `notification` block), every value a string, `android.priority` `HIGH`, `android.ttl` what is left of the 6 hours after which an event is dropped (`PAIRING_EXPIRY`: of its 5 days, and never past the end of the pairing):

| Key | |
|---|---|
| `event` | Id of the event; the app shows the same id once |
| `device` | Id of the device record |
| `type`, `typeName` | The type (`TEST` for a test, `PAIRING_EXPIRY` for the pairing warning) and its name |
| `title`, `body` | What is shown; `body` may be empty |
| `path` | Optional page of the IMS to open, starting with `/` |
| `po` | Optional id of a purchase order that can be received on the scanner (no current type sets it) |
| `at` | When it happened, ISO 8601 |

| Type | When | Title | Body |
|---|---|---|---|
| `NEW_ORDER` | An order is first seen in Processing, Allocated, Picking or Packing; once per order | `New order <number>` | The order's total as the sales order page shows it (incl. VAT and shipping, in the order's currency), for example `£123.45`; empty when there is no usable total |
| `OPEN_ACTION` | A warning or error on the user's IMS bell | The notification's title | empty |
| `PO_BOOKED_IN` | The 3PL books in a purchase order ASN: once when partly (with units), once when complete | `<PO>: 40 of 100 booked in` / `<PO>: all booked in` | empty |
| `RETURN_REQUEST` | A customer's return (withdrawal) request is recorded as submitted | `Return request, order <number>` | empty |
| `PAIRING_EXPIRY` | This device's pairing ends within 5 days | `Scanner pairing expires soon` / `Scanner pairing ends soon` | `Open the IMS Scanner app before <date> to stay paired.` / `This pairing ends on <date>. Before then, pair the IMS Scanner app again with a new code.` |

`PAIRING_EXPIRY` (`typeName` `Scanner pairing`, no `path`, no `po`) is not one of the types of `GET /push` and cannot be switched on or off; `PUT /push` refuses its id. It goes only to the device concerned, if that has an `fid` and at least one type on. Before the unused limit (30 days) it is sent once per stretch without use: any authenticated request starts a new one, and a warning still waiting is then dropped. Receiving it is not a request and does not extend the pairing. Before the age limit (365 days) it is sent once. `<date>` is in the organisation's time zone. The app shows it as any other notification (channel "Scanner pairing"). Since app 0.5.2 a tap opens the app's Settings, where "Pair again" is.

The text passes through Google: it holds document numbers, unit counts, the order value and bell titles only, never a customer name, address, e-mail address or free text. Events are found once a minute by the `mobile-push` cron job, so an order that is processed and despatched within the same minute is not announced.

## PIN sign-in

`GET /operator` lists who can sign in: every active internal user (any role except Supplier) with a scanner PIN, sorted by name. It carries the id and the name only. It is empty while the scanner's "Ask for a PIN" switch is off, and needs no PIN sign-in itself.

`POST /operator` checks `pin` against one user: `userId` from the list, or without `userId` the person who paired the scanner. Omit the field for that; `null`, an empty string, a non-string or more than 64 characters is `400 invalid`. A new sign-in replaces the one before it.

An unknown user, an inactive one, a Supplier, one without a PIN and a wrong PIN all answer `401 unauthorized` "Incorrect PIN.". A failed sign-in leaves an existing sign-in in place.

Two limits count wrong PINs, each over a sliding five minutes: 5 per scanner for all users together, and 10 per user for all scanners together. Past either one the answer is `429 rate_limited`, also for a correct PIN. A successful sign-in does not reset the count.

A PIN also locks. After 20 wrong PINs against a user since their last successful PIN sign-in or PIN set, their PIN is locked until they set a new one in the IMS. While it is locked, `POST /operator` for that user answers `422 refused` with a message saying so, for a wrong PIN and a correct one alike (the 20th wrong attempt already answers that). The five-minute limits still apply first, so it can also answer `429`. A successful sign-in sets this count back to 0. The user stays in `GET /operator`, and paired scanners are not revoked. It is `422`, not `401`, so that the app shows the message.

A new PIN must not look like a date: 6 digits read as DDMMYY, MMDDYY or YYMMDD, or 8 digits read as DDMMYYYY, MMDDYYYY or YYYYMMDD with a year from 1900 to 2099, are refused. PINs set earlier keep working.

The sign-in ends with `DELETE /operator`, after 30 minutes without a request, when the user sets a new PIN, has their password, e-mail or role changed or is deactivated, when the scanner is revoked and when the switch is turned off. The scanner then acts as before the sign-in, with the capped role of the person who paired it, and `GET /meta` shows `operator: null`. If the person who paired the scanner is deactivated, or their password or role changes, the device token itself stops working (`401`). A password reset (by an administrator for someone else, or by the e-mailed link) also removes the PIN itself and the wrong-PIN count: until the user sets a new one they are not in `GET /operator` and their old PIN answers `401`. A user changing their own password keeps their PIN.

Repeating a write answers as before whoever is signed in by then (see [Repeating a write](#repeating-a-write)).

Compatibility: `userId` and `GET /operator` are additions. A request without `userId` checks the same PIN as before; the one difference is that a successful sign-in no longer resets the wrong-PIN count.

## Shapes

```ts
type CatalogueItem = { id: string; sku: string; name: string; barcode: string | null; mpn: string | null; imageUrl: string | null; active: boolean }
type ProductCard = CatalogueItem & {
  hsCode: string | null
  // For the printed product label (GPSR). Missing object = an older IMS. Each field is a string or null (empty = null).
  // `countryOfOrigin` is the English country name, and null where nobody gave the origin (see below).
  label: { countryOfOrigin: string | null; manufacturer: string | null; manufacturerCity: string | null }
  stock: { warehouseId: string; code: string; name: string; qty: string; available: string }[]
  openPos: { id: string; reference: string; supplier: string; qtyOpen: string; expectedDelivery: string | null }[]
}
type Meta = {
  apiVersion: 1; serverVersion: string
  app: { version: string; size: number } | null  // see App update
  device: { id: string; name: string }
  operator: { name: string; role: string; expiresAt: string } | null  // null while pinRequired is false
  pinRequired: boolean
  goodsInWarehouseId: string | null
  moveTargets: { id: string; code: string; name: string; type: 'STANDARD' | 'QUARANTINE' | 'RESTOCK' }[]
  scrapReasons: { id: string; name: string }[]
  stockCounts: true
  transfers: boolean
  shortResolutions: ('COMING_LATER' | 'SUPPLIER_REFUND' | 'WRITTEN_OFF')[]
  shortClosing: boolean  // closing can be offered on this scanner, whoever is signed in
  supplierReturnOutcomes: ('CREDIT' | 'REPLACEMENT')[]
  supplierReturnReasons: { id: string; name: string }[]
  push: boolean
  quarantine: { id: string; code: string; name: string } | null
  returns: boolean
  returnReasons: { id: string; name: string }[]
  parcel: { from: CountWarehouse; to: CountWarehouse } | null
  stockWarehouses: CountWarehouse[]
  adjustReasons: { id: string; name: string; effect: 'REDUCES' | 'ADDS' | 'BOTH' }[]
}
type QuarantineItem = {
  productId: string; sku: string; name: string; barcode: string | null; imageUrl: string | null
  qty: string; available: string; since: string | null; holds: QuarantineHold[]
}
type QuarantineHold = { id: string; qty: string; reason: string; at: string; by: string }
type CountWarehouse = { id: string; code: string; name: string }
type ExpectedTransfer = {
  id: string; reference: string; from: CountWarehouse; to: CountWarehouse
  dispatchedAt: string | null; courier: string | null; trackingNumber: string | null; linesOpen: number
}
type TransferForReceipt = ExpectedTransfer & {
  lines: { id: string; productId: string; sku: string; name: string; barcode: string | null; imageUrl: string | null; qtySent: string; qtyOutstanding: string }[]
}
type ShortLine = {
  poId: string; poLineId: string; reference: string; supplier: string; productId: string; sku: string; name: string
  barcode: string | null; imageUrl: string | null; qtyOrdered: string; qtyReceived: string; qtyShort: string; qtyAwaitingReplacement: string
  since: string | null; comingLater: { qty: string; note: string | null; at: string } | null
}
type ShortAnswer = {
  requestId: string
  closing?: {  // only for SUPPLIER_REFUND and WRITTEN_OFF
    id: string; resolution: 'SUPPLIER_REFUND' | 'WRITTEN_OFF'; qty: string; billedQty: string
    creditNoteDrafted: boolean; undone: boolean
  }
}
type SupplierReturnSource = { poId: string; poLineId: string; reference: string; supplier: string; receivedAt: string | null; returnable: string }
type ParcelItem = { productId: string; sku: string; name: string; barcode: string | null; imageUrl: string | null; qty: string }
type ParcelView = {
  parcel: { id: string; reference: string; lines: ParcelItem[] } | null
  stock: (ParcelItem & { available: string })[]
  sent: { id: string; reference: string; dispatchedAt: string; units: string; notice: 'SENT' | 'MISSING'; message: string | null }[]
}
type CountSummary = {
  id: string; reference: string; warehouse: CountWarehouse; kind: 'ROLLING' | 'WHOLE' | 'CHOSEN'
  createdAt: string; lines: number; counted: number
}
type CountDetail = CountSummary & { open: boolean; items: CountItem[] }  // open: false once posted or cancelled; items by SKU
type CountItem = { productId: string; sku: string; name: string; barcode: string | null; imageUrl: string | null; countedQty: string | null }
type GoodsInItem = { productId: string; sku: string; name: string; barcode: string | null; imageUrl: string | null; qty: string; available: string }
type ExpectedPo = { id: string; reference: string; supplier: string; status: string; expectedDelivery: string | null; trackingNumber: string | null; linesOpen: number }
type PoForReceipt = ExpectedPo & {
  destinationWarehouseId: string
  lines: { id: string; productId: string; sku: string; name: string; barcode: string | null; qtyOrdered: string; qtyOutstanding: string; qtyAwaitingReplacement: string }[]
}
```

`ProductCard.label` rules:

- A variant takes each field it has none of from its parent, field by field.
- `countryOfOrigin` is never a guess. The WooCommerce product import stores `CN` where the shop has no origin; such a stand-in is recorded (`Product.countryOfOriginStandIn`) and answers null. Where nothing is recorded (rows from before this was added), a stored `CN` also answers null; any other country answers its name. Customs and warehouse data still use the stored value.
- `manufacturer` and `manufacturerCity` come from the shop attributes `pa_manufacturer` and `pa_manufacturer-city` of the product in the shop's source language. IMS never writes them to the shop.
- Existing products are filled by a **full** WooCommerce product sync. The normal sync reads only products changed in the shop since its last run, so it fills a product only when that product next changes. See the WooCommerce help page, "Label fields".
