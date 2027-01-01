# Returns (RMA)

One place for every return, withdrawal and refund-only request: what has been asked, what happens next, who does it and whether it is late.

> **The section is switched off until it is released.** While it is off there is no menu entry, no button on an order or a customer and no line on the dashboard, and nothing can be opened or changed. A case that already exists can still be read. An administrator controls it with `return_cases_enabled` (see [Installation](installation.md)).

## Refunds of orders sent before IMS started

> **This is off by default.** An administrator turns it on with `npm run settings:set -- --key wc_prestart_refund_tasks_enabled --value true --by "<name>" --reason "<why>" --yes`. While it is off, IMS behaves as it did before: nothing is listed.

An order sent before the opening stock was counted is not a sales order in IMS. If the shop refunds it later, IMS books nothing, even when the goods come back. With the switch on, IMS raises one task for each such shop refund under **Sync > Exceptions**, in "Refused or stalled actions", and alerts the administrators after 24 hours if it is still open.

- **What it shows:** the shop order number, the refund number and date, the SKUs and quantities, and the amount. No customer details.
- **What you do:** find out whether goods came back. **Check first whether the stock was already corrected** (look at the product's recent stock adjustments, and at what Qoblex booked while Qoblex still holds the stock). If goods came back and are not in stock, book them in with a stock adjustment. Then press **Goods booked in by hand**, **Nothing came back** or **Already corrected**. IMS books nothing itself when you press these. A closed task is not raised again.
- **Money:** IMS makes no invoice or credit note for these refunds. The refund stays with the system that made the invoice.
- **"This order was not settled before IMS started":** the order should be in IMS. Import it instead of booking goods from the task, then check the refund on it. Once IMS holds the order with the refund recorded on it, the daily check closes the task as **Order imported**. A task stays open if IMS took the order in as history and brought no stock back: answer it like any other.
- **"The shop never marked this order as sent":** probably nothing needs to come back.
- **"The opening-stock date is not recorded":** IMS cannot tell whether the order is an old one. Check it before booking anything. In that state the daily check below does not run.
- **Gift cards** are never stock. Close the task with **Nothing came back** and check that the card was cancelled. A task with a gift card on it says so.
- **A refund made before the opening stock was counted** is not listed: the count already reflects it.

**The refund record.** **Show the refund record** on a task opens a page with what the shop stated: the dates, the amount in the order's currency, and each line with its SKU, name, refunded and ordered quantity, the matching IMS product, and whether it is a gift card or a kit. While the guided booking below is off, it is read-only: nothing is booked from it. Closing the task stores your answer, your name and the time on the record. It holds no customer details. A task raised before records existed gets one at the next daily check.

If IMS could not write a task for a refund recorded on a historical order, the daily check writes it later.

IMS notices these refunds from the shop's order and refund messages, and once a day also reads the shop's orders with a full or partial refund that changed since the last read (the first read starts at the opening-stock date; a long list is finished over several hourly runs). A **partial** refund can also make IMS take the old order in as history; the refund is then recorded on it with no stock coming back, and the same kind of task is raised, once, when that happens.

### Booking the goods from the task (guided booking, off by default)

> An administrator turns it on with `npm run settings:set -- --key prestart_refund_booking_enabled --value true --by "<name>" --reason "<why>" --yes --confirm-admin`.

**Before the first booking**, add the adjustment reason under **Settings → Inventory → Stock Adjustment Reasons** (IMS does not create it): name exactly **Return of an order sent before IMS**, stock effect **Adds stock**, account = your **cost of goods sold** account. The returned value is credited there, which undoes the cost the old system booked for the sale. Agree the account with your accountant. Without this reason, or without an account on it, goods that came back cannot be booked; the other answers can still be saved.

Open **Show the refund record** on the task. Under **Book what came back**, choose for each line:

- **Came back**: choose the warehouse that physically has the goods, the quantity and the unit cost. Leave the cost empty to use IMS's average cost (that warehouse's, else the product's over everything ever received). If IMS holds no cost, type one; type 0 only if the goods really cost nothing. Tick **More of this line is still expected** when only part has arrived, and the task stays open.
- **Did not come back**: nothing is booked.
- **Already corrected by hand**: nothing is booked. Check the list **Stock added for these products since the refund** first, so the same goods are not added twice.
- **Decide later**: the line, and the task, stay open.

**Save** books every "came back" line at once, as stock adjustments you can see in the product's stock history, and closes the task when no line is left open. If anything is refused, nothing at all is saved and the message says why.

- IMS never books more of a line than was refunded, or more of a product over all refunds of one order than the order had. Where the order had the product on several lines, the ceiling is all of them together (the record shows that line's ordered quantity as not known). Pressing Save twice books once.
- Where IMS does not know how many the order had (the record holds no order total of the product, for example because the shop no longer had the order when it was made), you must tick that you checked the quantity against the order in the shop.
- For a kit, booking more of a part than today's recipe gives for the kits refunded also needs that tick: the recipe may have changed since the sale, so IMS cannot refuse it outright.
- **Kits** are booked as their components, by today's recipe, which may have changed since the sale: correct the quantities (0 leaves a part out). A kit line is booked once.
- **A line IMS could not match to a product:** enter the SKU of the product that came back.
- **Gift cards** and non-stock items are never booked. A gift card that is part of a kit is not offered with the kit's other parts; check that the card was cancelled.
- **While Qoblex holds the stock** (the default), Qoblex books the return first. Enter its return number, its date and the warehouse it went into. The stock journal takes that date: a return dated before IMS took over the Xero journals is not sent to Xero, because Qoblex posted it. A return dated before the opening stock was counted is already in IMS and cannot be booked. A return dated on the counting day itself cannot be booked from the task either, because IMS cannot tell whether the count included it: compare with the count, then close the task with **Already corrected** if it was included, or add it with a stock adjustment and close with **Goods booked in by hand**. That hand adjustment posts its own journal, dated today: **first check that Qoblex has not already posted one for the same return**, or Xero has it twice.
- **Once IMS is the stock master** (`prestart_refund_ims_is_master`, same command), the Qoblex fields are gone, the warehouse starts at the default return warehouse, and the journal is dated today.
- **Credit note:** IMS makes none for these refunds. Xeroom makes it while it is installed; after that finance makes it by hand in Xero.
- **A booking that was wrong** is corrected with an opposite stock adjustment; the movement itself cannot be edited.
- **A refund deleted in the shop:** the daily check closes an open task as **Refund deleted in the shop**. If goods are already booked from it, the task stays open and no more can be booked from it: check what was booked, correct it with a stock adjustment if it is wrong (IMS reverses nothing), then close the task with its buttons. If the shop has the refund again at a later check, booking is possible again. A deletion after the task was closed is not noticed.
- Booking needs the sync permission, the stock adjust permission and a recent sign-in. Tasks for orders that should be imported, or raised while the opening-stock date was missing, cannot be booked from.

### Partial refunds of orders held as history (off by default)

A partial refund can make IMS take an old order in as **history** (no stock, no cost). By default the refund is then recorded on the order like any refund: no stock comes back, and IMS asks for a credit note for an invoice it did not make.

> An administrator changes that with `npm run settings:set -- --key prestart_refund_divert_historical_enabled --value true --by "<name>" --reason "<why>" --yes --confirm-admin`. It needs the task switch above.

With it on, a shop refund of such an order (sent before IMS started, refunded after the opening stock was counted) is **not recorded on the order**. It gets the same task and refund record, IMS asks for no credit note, and the order page lists it under **Shop refunds not recorded in IMS**. So the order does not show as refunded in IMS and IMS reports do not deduct the refund. Refunds already recorded on such orders stay as they are. An order IMS itself despatched (a shipped shipment or a booked cost) is not affected. A refund left to its task is never recorded later, also when the switch is turned off again.

### Turning the switches on

Turn them on in this order. All are off by default.

1. `wc_prestart_refund_tasks_enabled`: refunds are listed as tasks. Nothing is booked.
2. Add the adjustment reason (see below), then `prestart_refund_booking_enabled`: the goods can be booked from a task.
3. `prestart_refund_divert_historical_enabled`: refunds of historical orders get a task and no credit note. It must be on before IMS ever makes sales credit notes itself.
4. `prestart_refund_ims_is_master`: only when Qoblex is made read-only, after every open task is closed.

## What is not built yet

These steps have no button yet. The case shows the next step in words and you do it outside the case.

- Linking a refund made on the order page to a case. A refund made with the refund dialog on the order page is **not** linked to any case. A WooCommerce refund is matched only to a refund the case has requested (see below).
- A button for cancelling the units and refunding in one step, recording that nothing is charged, and giving store credit from a case. The webshop can do the first and the last (see [Cancel with a refund](#cancel-with-a-refund-and-store-credit)); nothing calls it yet.
- Reopening a closed case.

## The list

**Sales > Returns (RMA)** shows cases in the tabs **Open**, **Closed** and **All**. Late cases come first, then the oldest. The amount of an open case is what the request comes to; a closed case shows what was refunded, or nothing. The cards on an order and a customer show open cases first, newest first.

The buttons above the list count the open cases of each stage and filter by it:

| Stage | Meaning | Next step by |
|---|---|---|
| To decide | A request with no answer yet | Support |
| Stopping shipment | Approved, and units that have not left must not be sent | Warehouse |
| Waiting for goods | Approved, and units are expected back | Warehouse |
| Refund to pay | Money is owed to the customer | Accounts |

**Late** shows the cases that are late. You can search for an RMA number, an order number, a customer or a SKU, filter by stage, kind, source, reason, who has the next step and the date received, and choose the columns. The filters are part of the page address, so a filtered list can be bookmarked or sent to a colleague. On a phone each case is a card.

## When a case is late

- The refund due date has passed (the day itself is not late), unless only goods are awaited and nothing is left to pay.
- A request has had no answer for more than 3 days.
- A requested refund has not been recorded as paid for more than 3 days.
- Goods have been awaited for more than 30 days since the approval.

The number of days can be changed with `npm run settings:set` (`return_case_late_unanswered_days`, `return_case_late_goods_days` and `return_case_late_unpaid_days`).

## Opening a case

Use **New case** on the list, or **Open return or refund** on an order. Choose the order, what it is (return, withdrawal or refund only), the quantity and reason for each line, and any amount without an item (shipping, goodwill or a fee of the order, without VAT).

- A case needs an order: a quote cannot have one and shows no button. Orders in any status can.
- A line shows how many units can still be taken. Units that another open case already holds are not offered again, and an order refunded in full (also by amount only) has none left.
- A unit and its money are claimed once. While a case holds units or money (also before it is approved), a refund made on the order page cannot take them: the refusal names the case. All cases of an order together cannot claim more money than the order has left. Goodwill, fees and units together cannot claim more than what is left of the money paid for the items (the shipping paid is not part of it), and the cases together cannot claim more shipping than is left. Goodwill that is not for a particular item is taken from money no other case claims and that the case's own units are not waiting for. A case of the kind "not known" holds nothing until it is decided.
- Of a kit of which only part has been sent, only the parts that left can come back: choose the single parts. It cannot be cancelled or come back as a whole kit. The kits of the line that left complete can still come back whole, as long as no claim on a single part has used one of their parts. A claimed single part counts as the kit it breaks into, and it claims no money until an amount is agreed for it at approval.
- A withdrawal is recorded as the customer made it, even above the quantity ordered. The case never claims more than the line has.
- A line whose stock records cannot be read is shown with an explanation and cannot be chosen.

## Deciding a case

The case page shows the next step, the items, the units still to be stopped, the amounts, the total with VAT, the refund, the text the customer reads and a timeline.

- **Approve**: enter the quantity of each line. Where only one way is still possible and it is not what was asked (for example the units have shipped since), the form says so and approves the possible one. Where units could either be held back or come back, choose **Do not send** or **Comes back**; the number possible for each is shown. When some units of a line are still to be held back and the rest come back, choose **Some of each** and say how many are not to be sent; the case then has one line of each. For a single part of a kit, also enter the **amount to pay for this part**, without VAT (0 if nothing is paid for it): a part has no price of its own.
- **Reject**: write why. The reason is for staff only and is added to the staff notes.
- **Customer withdrew the request**: closes the case. Not offered once goods have been booked or a refund has been made. It is also refused when another case's refund has refunded the whole order and counted units of this case as not to be sent.
- **Change amounts without an item**: before approval this needs permission to process sales orders; after approval it needs permission to refund.
- **Staff notes** are never shown to the customer.

**Copy instructions** puts the return instructions on the clipboard in English, German, French or Spanish, when the case is waiting for goods.

If the order is cancelled or its lines are changed, its cases move to the stage that now applies and the timeline says why. An order that a case holds cannot be closed without a refund (it is on hold): the case has to be withdrawn or end first. A case that can no longer be withdrawn releases the hold once a refund has taken its units off the order.

## Stopping units before they ship

IMS cannot tell whether the warehouse still sends a unit, so a person has to confirm it. After an approval with **Do not send**, the case shows **Stop before they ship** with the units of each line. Ask the warehouse, or check that the parcel has not left, then enter how many will not be sent and press **Confirm stopped**. You can confirm some now and the rest later.

If what is left to stop has changed since the page was loaded, nothing is confirmed: reload the page and check. While nothing can be refunded only because units are unconfirmed, the case says so instead of offering **Request refund**.

The order stays on hold until a refund takes the units off it, or the case is rejected or withdrawn. An order the case had put on hold then goes back to its earlier status (a paid order that was waiting for payment goes to Processing). An order that was on hold before the case is released only when that hold was for the payment and it has been paid; otherwise it stays on hold and the activity log asks you to check it. Where no warehouse system is connected, IMS may confirm the units itself at approval.

## Refunding the customer

Like the rest of the section, this is not switched on yet.

### Request the refund

Press **Request refund**. The form shows what is payable now: each row with its units or what the money is for, its amount without VAT and the most it can be. You can lower an amount or **Leave out** a row, and put it back. Goodwill that is not for a particular item is left out as a whole, and can be requested later. The order discount, the total without VAT and the figure to pay with VAT are shown in the order currency. IMS works out every figure; where a request is not possible, or needs care, the form says why. The case's units are paid their price, but never more than what is left of the money paid for their line (its price less its share of the order discount) and for the items: where goodwill or another refund has already given back part of that money, they are paid what is left, which can be 0. Goodwill on a line, given earlier or in the same request, is deducted from what that line's units still bring, and money charged for shipping and not yet refunded is kept for a shipping refund: goodwill, fees and agreed amounts are paid out of what the items were paid too. Goodwill you have not typed is lowered to fit, and an agreed amount, a fee or a typed figure that does not fit is refused. The form says when an item or goodwill comes to less than agreed because money was already paid back or claimed. Where less than the price is paid, the order discount taken off is adjusted so that sales and discount still add up. A refund of everything that is left cannot be requested while goods are still to be sent: lower it, mark the units as not to be sent in a case, or request it after they have been sent.

- VAT is added to the amounts where they have it. The figure with VAT comes from the rates at the time of the request and does not change if a tax rate is edited later.
- The refunds of an order together cannot pay back more, VAT included, than the customer paid. This can happen where the lines have different VAT rates: the form then says by how much, and you lower one of the amounts.
- **The refund that takes the last of an order** comes to what is left of the order's total: the total less every refund made before it, from a case, from the order page or from the shop. So four items at 24.99 paid 99.96 ask for 99.96 when everything goes back at once, not 99.98. The request preview, the case page, the "Refund in WooCommerce" task and the recorded payment all show that figure. Before the last one, each refund is worked out from its own amounts, so the last one can differ from its items' price by a few pennies. A difference larger than rounding can make (a minor unit per refund line, at most 1.00) is not taken up. Refunds of EU scheme orders state their own figures and are left as they are. A refund whose "Refund in WooCommerce" task already asked for another figure keeps that figure.
- A case on a cancelled order cannot be refunded from the case, and IMS cannot make a refund for a cancelled order at all. Pay the customer back and correct it in the accounting system by hand, then note it on the case. If the order's invoice is already in the accounting system, the task for the order under Sync > Exceptions says what to credit.
- You cannot cancel an order while one of its approved cases still has money to pay back on a paid order and no refund has been requested. The message names what to do first: request that refund; or press **Confirm stopped**, if the refund cannot be requested until the items are confirmed as not sent; or answer the question on the case; or, when only the rest of a payment is still to be requested, wait for IMS to request it or press **Do not pay the rest**. A cancellation made in the webshop is never refused.
- **Never charged.** An order that was not paid (also not in part with store credit) and not invoiced needs no refund: cancel it, and a case that covers every unit still to be sent closes as "Cancelled, not charged". A case on only part of the order stays open. If a payment or an invoice is recorded on the order afterwards, the case opens again and the history says why. An invoice that IMS has deleted from the accounting system, or a parallel-run draft, does not count as invoiced.
- A case on a cancelled order with no payment or store credit recorded that still shows money to refund says "No payment is recorded on this order: check before paying anything back".
- Units coming back are payable once they are booked in. To pay before that, tick **Pay before the goods arrive** and give the reason.
- Units still to be stopped are payable once they are confirmed.
- If the case or the order changed while the form was open, nothing is requested: check the new figures and press the button again.
- If no answer comes back, press the button again. One refund is made, not two.

**A request moves no money** and makes no credit note yet.

### Pay it, then record it

The case shows **To pay** with the amount, the date it was requested, and when it counts as late. A person pays the customer: in WooCommerce for a shop order, otherwise the way the customer paid. IMS sends no money and writes nothing in the shop. For a shop order, IMS usually records the payment by itself when the WooCommerce refund arrives (see below), so there is nothing to type.

Requesting, marking as paid and withdrawing need a recent sign-in: IMS asks for your password if yours is older than 15 minutes, and keeps what you typed.

Then enter the day it was paid (not in the future and not before the request) and the payment reference, and press **Mark as paid**. Fill in the amount with VAT only if what was paid is different: the refund and its credit note then take the paid amount, and the units stay as they are. The credit note is made at this point, and the case closes if nothing else is owed or awaited.

For a shop order, also say how it was paid:

- **Refunded in WooCommerce**: IMS keeps expecting that WooCommerce refund and, when it arrives with the same amount, attaches it to this refund. Nothing is booked a second time.
- **By bank transfer, not in WooCommerce**: the "Refund in WooCommerce" task is closed. A WooCommerce refund that arrives later for the same amount may be that payment or a second one, so IMS asks; one for another amount is a separate refund.

The amount shown as paid, to staff and to the customer, is the amount with VAT that was entered or that WooCommerce sent.

### When the refund is made in WooCommerce

IMS records the payment by itself when all of this is true: exactly one refund of the order's return cases is waiting to be paid, no other open refund of the order is for the same amount, and the WooCommerce refund is in the order currency for exactly that amount including VAT. The day of payment is the day of the WooCommerce refund (never before the request). The activity log says that IMS linked it, and why.

Otherwise nothing is booked, the case shows the question, and the refund is also listed under **Sync > Exceptions**. One answer closes both. It needs the right to refund sales orders and a recent sign-in.

| Answer | What happens |
|---|---|
| **This paid it** (the amounts agree) | The WooCommerce refund is attached to the request and the payment is recorded. |
| **45.00 is right** (the amounts differ) | The request is corrected to what was paid, then recorded as paid. |
| **The rest follows** (less was paid) | The same, and a second request is made for the difference, waiting for its own payment. On an order partly paid with store credit the difference is from the whole of the request, and the button states its money and store credit apart. On an order with a discount the second request carries the rest of the discount. |
| **Only 18.00 was paid** (the request is recorded as paid with more) | The record was wrong. The WooCommerce refund is attached and nothing is booked; correct the credit note and the payment in the accounting system by the difference shown. |
| **This was the rest: book nothing** (offered after **Only 18.00 was paid**, for a later WooCommerce refund of no more than what was short) | The WooCommerce refund is the rest of the case's refund, which its credit note covers. Nothing is booked and the question is closed for good. If you lowered that credit note in the accounting system after **Only 18.00 was paid**, raise it again by this amount first, otherwise this money is never credited. |
| **This is a separate refund** | The WooCommerce refund is recorded on its own. The case's request keeps waiting. If it takes units or money the case claims, the case asks about that. |

If a request is recorded as paid with more than WooCommerce paid, do not record a separate refund unless the money really was paid a second time: the page asks you to tick that first. A WooCommerce refund of 0.00 never asks a question on a case; while a refund asked for is still to be made in WooCommerce it can be held under **Sync > Exceptions**, like any other WooCommerce refund. A row that IMS is still reading, or whose amount it cannot read, is shown without answers: retry it under **Sync > Exceptions**.

With more than one waiting request, pick the request first. More than was requested is accepted up to what the lines of the request can still refund; beyond that IMS refuses and the question stays. Store credit is not money paid back and pays no request.

While the question is open, **Mark as paid** is not offered for the order's requests and **Next step** says to answer the question: the shop may already have paid that money. If the request is withdrawn first, the question stays on the case and only **This is a separate refund** is left. If an answer is refused, the question stays so that you can answer it later.

A second WooCommerce refund for an amount that is already attached to a case is never booked by itself: it asks. A WooCommerce refund that arrives after the request was withdrawn is recorded on its own, and the case asks you to look at it.

A case with a second request still to be made stays at **Refund to pay**, and the page says how much it is. IMS tries to make it again by itself. If it cannot be made, or you have agreed not to pay it, press **Do not pay the rest**: IMS will not ask for it and nothing is booked. Once the request has been made it can only be withdrawn.

### Cancel with a refund, and store credit

This is for the webshop. No screen offers it and nothing calls it yet; like the rest of the section it does nothing while return cases are switched off.

- **One step.** A case is opened to not send the units (all that are still to be sent, or the lines given), approved, and the refund is made, in one go. If any part is refused, nothing is left: no case, no refund, no released stock. The order itself is never cancelled by this step. "All" does not include shipping: it has to be asked for as an amount, and the answer says how much was not covered.
- **Units that may be at the warehouse.** The case is opened and waits for **Confirm stopped**. No money moves. The refund is requested afterwards.
- **The webshop's refund.** Where the webshop gave its own steps (it takes back what the items gave, and may give store credit), the webshop also makes the later refund. The case page says so instead of offering **Request refund**. If the webshop will not, a person with the right to refund can press **Refund without the shop's steps** and tick the confirmation: this refund does not handle the shop's store credit and gift cards, so check first what the webshop already did with them. The case history records it.
- **A withdrawn refund.** If a person withdraws the refund request, the webshop is told not to ask for it again, and IMS refuses its steps for that case so they cannot run twice. The case says so: request the refund from the case page if it is still due, after checking what the webshop already did.
- **An order never charged.** For the whole order, no refund is made: cancel the order. For part of it, the units come off with a refund of 0.
- **Store credit.** All or part of the refund can be given as store credit. The store credit part is its own refund, with an ordinary credit note number, recorded as settled in store credit; nothing waits to be paid for it. A WooCommerce order takes no store credit from IMS: give it in WooCommerce. The refund covers what was charged: store credit the customer used to pay when placing the order is not returned by it.
- **Store credit and money.** The refund is split into two: the store credit refund, which carries the units, and a money refund for the rest, which waits to be paid. The money refund is requested straight after the first one. If that fails, the case stays at **Refund to pay**, says how much is still to be requested, and IMS tries again by itself; **Do not pay the rest** drops it. That money counts as claimed by the case, so another refund or goodwill cannot take it. Because it is the second refund of the order, its accounting can wait until the first one's journal has posted; **Mark as paid** is available after that. While it waits for the first one's accounting, the nightly job does not report a failure; after two days it does (also if accounting sync is switched off).
- **Orders paid partly with store credit.** The request preview and the case state what to give back as money and what as store credit, money first. Pay no more than the money share, and record the payment with the amount left empty. A WooCommerce refund of the money share is matched to the request; give the store credit in WooCommerce as well. See [An order paid partly with store credit](sales.md#an-order-paid-partly-with-store-credit).
- **Do not cancel the order while the rest is not requested.** IMS cannot refund a cancelled order. If the order is cancelled anyway by the webshop or by an EU withdrawal, the cancellation is not refused: a task with the order and the amount appears under **Sync > Exceptions** (not on the order itself). Pay it back by hand, correct the accounting system, then press **Do not pay the rest** (which also closes the task).

### Withdraw a request

Use **Withdraw the request** only if no money has been paid back. No credit note is made, and units that were taken off the order are owed to the customer again. A request can also be withdrawn after the nightly batch has run for the order: IMS then puts the amount back into deferred revenue with an entry of its own, and marks the order as deferred again if a later refund of the rest had cleared that mark, so the next batch does not defer it twice. IMS refuses when it can no longer take the request back, and says why. If the order has been marked as shipped in the meantime, the units are not reserved again and IMS says so: send them by hand, or cancel them in a new case.

## Booking goods in

When the parcel arrives, open the case and use **Goods coming back**. Each line shows how many are still expected and how many are already booked, and where to.

1. Enter how many arrived.
2. Choose where they go: one of your own active warehouses, or **Scrap**.
3. Press **Book in**. To split a delivery, book one part, then the rest.

**Booking goods in does not refund the customer.** The refund is a separate step (see above).

- Stock enters the warehouse at the cost at which it left, and the books get one entry, dated today: stock up, cost of goods sold down. A warranty replacement's cost goes back to the warranty account.
- For goods on an order that has not been invoiced yet, cost of goods sold does not hold their cost, so the nightly batch makes the entry once the order is invoiced. The case says so in a grey note; nothing needs doing. If someone takes that entry to post by hand (Integrations, Exceptions) and the batch runs while they hold it, the batch leaves it for good: it has to be posted by hand, even if the claim is released, and the case shows it in red. If the booking is taken back while such an entry is held, the entry says that nothing is owed for it; mark it handled to close it.
- **Scrap** records that the units came back. Nothing enters stock and their cost stays in cost of goods sold. The page asks you to confirm.
- Booking more than was approved asks you to confirm, and needs permission to adjust stock. You can never book more than was sent and has not come back already.
- If IMS has no record of what a unit cost when it left, it uses the average cost. Someone who may adjust stock can enter a unit cost instead; a cost of 0 has to be confirmed.
- On an **Unknown** case goods can be booked before the case is decided. On a withdrawn or rejected case nothing can be booked: open a new case.

**Undo** takes one booking back while its units are still in that warehouse and unused. Its accounting entry is mirrored, or cancelled if it was never sent. It is refused when the units have moved on, or when IMS cannot tell whether the entry reached the accounts; correct the stock with a stock adjustment then. If the entry is being sent at that moment, try again in a few minutes.

**Never arrived** records units that will not come, with a reason. Nothing moves and nothing is posted. **Proof of sending** records the day the customer showed they had sent the goods; for a withdrawal the refund is then due no earlier than that day.

Units recorded as never arriving can still be booked if they turn up: enter how many and book them in as usual. Up to the approved quantity this needs no further permission.

If goods arrive after the case was closed, or after they were recorded as never arriving, the case says so and waits until someone presses **This has been dealt with**.

If an accounting entry is still owed or was refused, the case shows what to do in red. The stock is booked all the same. Where taking a booking back leaves something to post by hand, the reminder names only the part that was claimed or marked as posted by hand.

### What booking in changes elsewhere

- A refund made on the order page cannot also return the stock of a line that has goods booked on a case. While part of the line has not been sent, refunding without returning stock would cancel the unsent units.
- A shop refund is recorded without restocking.
- A returns-inbox item for the same order and product is refused with the case number, unless a refund is already expecting it. Mark it **Refunded only** if it is the same parcel.

## Who can do what

| Action | Permission |
|---|---|
| See the list and cases | Sales |
| Open, approve, reject, withdraw, confirm stopped, staff notes | Process sales orders |
| Never arrived, proof of sending, answering a question on the case | Process sales orders |
| Book goods in | Receive purchase orders or adjust stock |
| Undo a booking, enter a unit cost, book more than approved | Adjust stock |
| Change amounts after approval | Refund sales orders |
| Request a refund, mark it as paid, withdraw the request | Refund sales orders |
