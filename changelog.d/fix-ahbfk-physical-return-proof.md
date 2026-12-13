### One logged return parcel can no longer prove two refunds (sales)
- A return in transit aimed at a quarantine or Restock warehouse now holds its logged parcels like any other in-transit return, because its arrival can be restocked into an ordinary warehouse. Only a refund that restocked at once into such a warehouse proves itself.
- A parcel logged after a later return document existed belongs to that document: a retry of an earlier refund's accounting can no longer use it.
- A returns inbox row adopted by a refund is no longer available as proof for another refund.
- A fully received return document stops holding later refunds once its restocked inbox row is erased or dismissed.
- The proof reader now requires the return document reader, so an in-transit return can never silently claim nothing.
- Tests: real-database cases for each path (quarantine-aimed return, kit return, later-document fence, adopted row, erased received row).
- Documented (no code change): a landed-cost or manufacturing revaluation difference on a refunded unit still in transit and not yet proven back stays in cost of goods sold; the arrival restocks at the document's cost.
