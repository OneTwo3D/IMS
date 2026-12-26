### Added

- Groundwork for closing missing units of a single purchase order line (no page or button yet): the closing and its undo as a service, with a
  write-off journal or a draft supplier credit note per bill for units already billed. While billed units of a bill are closed, that bill
  cannot be edited or deleted. A database migration adds the two tables.
