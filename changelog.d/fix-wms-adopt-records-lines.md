### Warehouse order adopted after an unrecorded create: IMS records what the warehouse actually holds (WMS)

- When a warehouse create had no recorded outcome and the warehouse already holds the order under IMS's own reference, the link is bound as before (the reference proves the identity). IMS now also reads that order's lines (read only), matches them to the order's lines (SKU compared case-insensitively, a renamed or remapped SKU matched, a kit order handled the way the despatch quantity check handles kits) and records them as what the warehouse holds, both as the link's sent-lines record and as its item snapshot, in the same transaction as the bind, with the order re-read there.
- Nothing is left unbound because the lines differ. If the order changed after the lost create (a refund, a quantity edit, a remap, a mixed-warehouse split), the record is the warehouse's, not IMS's, so the amend pass corrects the warehouse order on its next run. The push stamp is placed before the order's last change so that run is due.
- Items on the warehouse order that no line of the order can account for still bind the link and raise a standing high-severity Exceptions row ("Adopted warehouse order holds items IMS cannot match to a line") that names them.
- Lines that cannot be read (or a connector that cannot read them) bind with no record, as before.
- The operator Replay action records the lines in exactly the same way (it shares the bind with the sweep).

Docs: help-docs/warehouse.md, "Create outcome unknown".
