### A queued store order with no lines is read again before it is dropped

- An order waiting for an exchange rate, stored while it was unpaid and had no lines, is now read from the shop again before IMS retires it. If it has lines by then it is imported. If the shop cannot be read it stays in the queue and is tried again.
