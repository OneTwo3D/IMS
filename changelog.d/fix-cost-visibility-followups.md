### Cost visibility follow-ups (Warehouse and Read-only)
- Purchase order attachments (supplier quotes and proformas carry prices) are hidden from users without the purchase-price permission: the Attachments card is not shown, and the list, download, upload and delete routes refuse them on the server. Sales order attachments are unchanged.
- The Linked Landed Cost POs panel now shows the linked orders by reference and supplier for Warehouse and Read-only, without any amount.
- The dashboard's cost figures (COGS, profit, margin, inventory value, open PO values) are gated by the same `inventory.prices` permission as every other cost surface, instead of a separate sales-analytics role list. Visible roles are unchanged (Administrator, Manager, Finance).
- The Products CSV export no longer reads cost layers for a user without the purchase-price permission (the Inventory Value column stays blank for them).
- Recorded as decisions: the Warehouse ASN state on a purchase order is Sync-permission only, and the Awaiting approval state still shows to Warehouse and Read-only. A behavioural test now covers the sales order detail cost redaction.
