# Returns (RMA)

One place for every return, withdrawal and refund-only request: what has been asked, what happens next, who does it and whether it is late.

> **The section is switched off until it is released.** While it is off there is no menu entry, no button on an order or a customer and no line on the dashboard, and nothing can be opened or changed. A case that already exists can still be read. An administrator controls it with `return_cases_enabled` (see [Installation](installation.md)).

## What is not built yet

These steps have no button yet. The case shows the next step in words and you do it outside the case.

- Booking returned goods in from a case.
- Stopping a shipment.
- Asking for, or making, the refund from a case. A refund made on the order page with the existing refund dialog is **not** linked to any case.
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
- Goods have been awaited for more than 30 days since the approval.

The number of days can be changed with `npm run settings:set` (`return_case_late_unanswered_days`, `return_case_late_goods_days`, and `return_case_late_unpaid_days`, which is kept for requested refunds that are not paid).

## Opening a case

Use **New case** on the list, or **Open return or refund** on an order. Choose the order, what it is (return, withdrawal or refund only), the quantity and reason for each line, and any amount without an item (shipping, goodwill or a fee of the order, without VAT).

- A case needs an order: a quote cannot have one and shows no button. Orders in any status can.
- A line shows how many units can still be taken. Units that another open case already holds are not offered again.
- A withdrawal is recorded as the customer made it, even above the quantity ordered. The case never claims more than the line has.
- A line whose stock records cannot be read is shown with an explanation and cannot be chosen.

## Deciding a case

The case page shows the next step, the items, the amounts, the total with VAT, the text the customer reads, the refunds and a timeline.

- **Approve**: enter the quantity of each line. Where only one way is still possible and it is not what was asked (for example the units have shipped since), the form says so and approves the possible one. Where units could either be held back or come back, choose **Do not send** or **Comes back**; the number possible for each is shown. One case cannot split a line between the two: approve the one here and open a second case for the rest.
- **Reject**: write why. The reason is for staff only and is added to the staff notes.
- **Customer withdrew the request**: closes the case. Not offered once goods have been booked or a refund has been made.
- **Change amounts without an item**: before approval this needs permission to process sales orders; after approval it needs permission to refund.
- **Staff notes** are never shown to the customer.

**Copy instructions** puts the return instructions on the clipboard in English, German, French or Spanish, when the case is waiting for goods.

If the order is cancelled or its lines are changed, its cases move to the stage that now applies and the timeline says why.

## Who can do what

| Action | Permission |
|---|---|
| See the list and cases | Sales |
| Open, approve, reject, withdraw, staff notes | Process sales orders |
| Change amounts after approval | Refund sales orders |
