### Returning a refunded kit puts every component back into stock

- A refund of a shipped kit that returned it to stock put only the first component back. The other components got no stock and no cost layer, although the refund reported them as returned and the whole cost was credited back to Inventory. Every component now comes back, with its quantity and cost.
- Refunds made before this fix are not repaired by it: retrying one does not book anything a second time, and does not add the missing components.

Docs: none — the help pages already say that a returned kit comes back as its components.
