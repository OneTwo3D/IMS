### A queued store order with no lines is read again before it is dropped

- An order waiting for an exchange rate, stored while it was unpaid and had no lines, is now read from the shop again before IMS retires it. If it has lines by then it is imported. If the shop cannot be read it stays in the queue and is tried again.

### The Mintsoft discontinued mark waits for an unanswered write

- When a change of the discontinued mark got no answer, IMS now keeps its job open until that write can no longer arrive (15 minutes), also when Mintsoft already shows the wanted value or the product is set back meanwhile, and then reads the product once more.

### Go-live check R10 no longer reads a new row as stuck when clocks differ

- The check of sync rows still being processed now counts a row's age from the later of its creation and the start of processing. A row that is really stuck still fails the check.
