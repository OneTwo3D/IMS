### Groundwork for supplier replacements (purchasing)

Purchase order lines now record the returned units a supplier is to send again, and how many of them have arrived. Both are zero everywhere for now, and every figure that asks what is still to come, what may be billed or what is owed goes through one shared rule that reads them.

One thing changes today: on a line that received more than was ordered, the new-bill dialog of a supplier paid on receipt now offers at most the ordered quantity, which is the most the server accepts.

Docs: none — no screen or workflow changes; the dialog now offers only what saving already allowed
