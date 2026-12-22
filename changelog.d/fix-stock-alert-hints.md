### Fixed

- Stock difference alerts offer the possible mis-booking hint only between two variants of one product, or when exactly one SKU is short and exactly one is over by that quantity.
- Stock difference alert lines are listed by size of difference, largest first.
- The Mintsoft stock check takes its firing time as soon as the scheduled job calls it, so a slow start no longer makes the next hourly firing skip.
