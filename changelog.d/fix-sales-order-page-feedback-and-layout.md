### Sales order page: messages after actions, and tablet and phone layout (fix)

- Every row and panel action on the sales order page now reports what happened in a message at the bottom of the screen: success closes by itself, warnings and refusals stay until dismissed. A refusal is also written next to the button or section that caused it. These replace the browser pop-ups for sending e-mails and deleting a refund.
- Refusals read as sentences: "Error:" and internal class names are removed, and a few known messages say what to do next.
- Below 1024 px the order lines are cards, the totals take the full width, workflow buttons are at least 40 px high, and the sidebar starts hidden until you choose otherwise (this applies to every page).
- **Reopen for repack** moved into the shipment's options menu. Its confirmation and rules are unchanged.
- On a phone the order's header details no longer draw on top of each other, and long e-mails, addresses and order numbers wrap.
