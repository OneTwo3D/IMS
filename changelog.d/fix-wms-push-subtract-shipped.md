### Warehouse push: units already shipped by hand are no longer sent to the warehouse again (wms)
- The warehouse order is created and amended with ordered minus refunded minus the units already shipped outside the warehouse (a SHIPPED shipment the warehouse's own despatch did not drive, made before the push). Ordered 5, 2 shipped by hand: the warehouse is sent 3. A line shipped in full is left out; an order with every unit shipped is not created (parked with a reason) or amended to nothing.
- The link records the quantity actually sent per line, so the no-refund close's despatch cover stays consistent with what the warehouse was asked to ship.
- Fail closed: if the shipped units cannot be counted (a read that fails, a quantity that is not a number, shipped goods the line is not made of) nothing is sent for that order.
- Split-warehouse orders: the part is net of the units shipped by hand from the warehouse it serves; a part left empty by shipped units is shown as needing a person.
- Help docs (Sales) and the Mintsoft operations notes describe the rule and its limits.
