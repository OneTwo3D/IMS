### Clearer validation errors on the product, supplier and purchase order forms (UX)
- Empty required fields now say what to do ("Enter a SKU.") instead of the raw schema text.
- The invalid field is highlighted and focused on submit; the error clears once the field is corrected (e.g. choosing a supplier on a purchase order).
- Form-level errors on the supplier dialog and purchase order form now show at the top of the form, no longer below the fold or under the footer.

Docs: none — wording and focus behaviour of existing validation messages only; no documented flow changes.
