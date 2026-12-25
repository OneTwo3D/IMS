### Return cases: data model and service, switched off (sales)

- New tables for return cases (case, lines, amounts without an item, goods bookings, timeline) and nullable links from a refund and its lines to them. One expand-only migration.
- New administrator switch `return_cases_enabled`, off by default. **It is not ready for use:** there is no page or other way to open a case, and nothing differs while it is off.
- Internal service to open, approve, reject and withdraw a case, one function that works out the stage, and the state texts in English, German, French and Spanish. It writes no stock, refund, order status or accounting row.
- Erasing a customer removes the typed reason, staff note and refusal text of their return cases.
- An order that has a return case cannot be deleted.
