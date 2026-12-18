### Mintsoft returns warehouse: write-off route, two-way validation, refund advice (Mintsoft)

- A warehouse that is only a binding's **Returns go to** warehouse (for example RXT2) is not stock-synced, so the 3PL write-off advice for an unsellable unit there is now the IMS route (a real write-off at the 3PL and an IMS stock adjustment), not the main warehouse's align-down route. Only a binding's own warehouse gives that binding's route. The "Restock it as Sellable" advice now says "the warehouse this return is staged in".
- A binding can no longer be saved or re-activated on a warehouse that is another binding's returns warehouse (the check already worked the other way round).
- The refund dialog follows the binding's returns warehouse: an unsellable refund of units shipped from MIL1 names RXT2 when that is the binding's returns warehouse, and takes the returns warehouse's (IMS) write-off route.
- A returns warehouse that is available for sale or synced to the store is refused (the binding's own warehouse excepted); the Returns go to list hides them. Check both flags on the warehouse before choosing it.
- Saving a binding from another control (for example the align-down reason) no longer writes the returns warehouse back: it is left out of that save. The returns-inbox audit event now records the warehouse the return was staged in.

Docs: help-docs/warehouse.md (Returns go to, per binding), help-docs/stock-control.md (refund dialog advice).
