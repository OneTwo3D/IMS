### Hand-linked warehouse tasks and unearned-hold release: review follow-ups (warehouse, accounting)
- A hand-linked order's warehouse task raised while the create was in flight is now also pointed at the real warehouse id when the sweep adopts a parked (AMBIGUOUS_CREATE) create; a failed update is logged as a warning in the order's activity instead of the console only.
- Recording a created warehouse id no longer queues on the order lock for orders that have no such task (cheap unlocked check first).
- A handled hold whose row predates the in-warehouse marker now raises the task when the legacy bridge adopts the order.
- A link-time "WooCommerce status not verified" hold of an order that is already in the warehouse now raises the check-it task (after the live status read), once.
- Confirming an asserted unearned revenue reversal: the "still parked" notice now lists each refund with its own reason and only retryable ones say to confirm again; refunds held by another unconfirmed journal name it; already-released refunds are not listed.
- The lock/connection failure classifier now recognises the real Prisma 7 + driver-adapter error shapes (SQLSTATE under the driver-adapter cause, P1008, P2037, pool acquisition timeout).
- The audit entry of a repeat confirmation whose release fails again names the failures instead of saying nothing was waiting.
