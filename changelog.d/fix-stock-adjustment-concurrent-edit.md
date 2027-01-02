### Editing a stock adjustment twice at once no longer books the change twice

- Two saves of the same adjustment at the same moment (two people, two tabs, or a repeated request) both applied the change, leaving stock on hand and cost layers wrong. The edit now reads the adjustment again after locking the stock level and the movement, so the second save starts from what the first one saved.
- An edit of an adjustment that was removed in the meantime is refused with a sentence asking you to reload the page.
