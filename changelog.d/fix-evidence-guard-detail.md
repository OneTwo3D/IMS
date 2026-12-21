### Stock-movement evidence guard errors now say what evidence was missing (inventory)
- The database guard that refuses inbound movements without cost-layer evidence and outbound movements without COGS evidence now adds a DETAIL (movement, product, warehouse, reference, what was expected and found) and a HINT. The error message text and SQLSTATE are unchanged.
