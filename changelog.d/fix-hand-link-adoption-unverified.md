### Hand-linked orders: follow-ups to the bridge-adoption task (woocommerce)
- When the legacy bridge adopts a Mintsoft order for a hand-linked order whose hold says "WooCommerce status not verified", the row is now rewritten to "in the warehouse, status not verified" and a check-it task is raised with the real Mintsoft id (in the same transaction as the link). Before, the row kept saying the order was held from the warehouse while it was live there.
- A hold you had already marked handled while the order was not in the warehouse now raises the task too when the bridge adopts the order (the task says so); it is raised once.
- A bridge link in state CANCELLED no longer raises a stop-it-in-the-warehouse task (the warehouse order is already cancelled). A dead-lettered link raises a task that says to search the warehouse system by the order reference.
- A task raised while the warehouse order id was unknown is now pointed at the real id as soon as the push sweep records it (it used to wait for a same-status redelivery from WooCommerce).
- A re-surfaced row that has to be replaced keeps its original arrival time.
