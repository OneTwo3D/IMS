### Supplier return warnings that are written late

- If the server stopped right after a supplier return was booked and the request was never repeated, the return's warnings and notices for Finance stayed unwritten. The accounting sync run now writes them a few minutes later (no new scheduled job).
- A warning written late no longer calls a supplier credit note a draft to post or discard once it has been posted or deleted.
- A warning written late no longer states an out-of-date "could not be auto-created" return credit figure after a newer return, or a change to a credit, on the same order.
- The "returned" activity entries of a return booked on the order page are now saved together with the return.
- A return journal marked handled while its warning is being written is no longer at risk of being listed again, and a warning that fails part-way is not written twice on the retry.
