### Double-postage check retried after a failed merge evaluation (WMS)

- Fixed: a possible double postage on a warehouse-merged order is no longer lost when the first evaluation hits a transient database error after the link is re-pointed. The link now records when its double-postage check completed (new nullable column `wms_order_push_links.double_postage_checked_at`, additive migration; links already MERGED at deploy are stamped as checked, so history is not re-flagged), and the WMS dispatch sweep re-evaluates MERGED links whose check is still due, 50 per pass. A flag is still raised at most once and only IMS rows are written; clearing a flag by hand does not re-open the check.

Docs: help-docs/warehouse.md (double-postage section) notes the retry.
