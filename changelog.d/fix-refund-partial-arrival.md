### A waiting refund can be finished when only part of the return has arrived (sales)

### Fixed

- A refund whose returned stock was not yet booked could not be finished when the warehouse had restocked only some of the returned units: every retry refused until the rest arrived. The retry now takes over the units that have arrived and books the rest into stock straight away, as the refund said. The arrived units are not booked a second time, and the margin reclass for them is raised as an owed posting.
- A unit taken over from the returns inbox by one refund is now counted against one order line only.
