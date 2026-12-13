-- prisma-schema-scope-ok: db-native data-only row move | reason: moves existing rows between two recordKind values; no table, column or index changes, so the Prisma schema is unchanged
-- Hand-linked orders: the open "WooCommerce cancelled or withdrew this hand-linked order" rows written by the first hand-link release were filed in the
-- order-edit-drift family, where nothing holds the order from the warehouse and nothing can mark them handled. Move the OPEN ones into their own family
-- (the one the code now reads, holds on and dismisses). DATA ONLY, idempotent (a second run matches nothing), no schema change. A row of the old family
-- that is not a hand-linked status row (it has no handLinkedStatus in its payload) is untouched. The `kind` the new family reads is taken from the
-- fingerprint the old writer already stored (["cancelled"|"withdrawal", status]); inWarehouse is left unset (unknown), so the badge reads as "held".
UPDATE shopping_sync_logs
SET "entityType" = 'SalesOrderHandLinkedStatus',
    "recordKind" = 'wc_hand_linked_status_change',
    payload = payload || jsonb_build_object('kind', COALESCE(((payload ->> 'fingerprint')::jsonb) ->> 0, 'cancelled'))
WHERE "recordKind" = 'wc_order_edit_drift'
  AND status = 'QUARANTINED'
  AND payload IS NOT NULL
  AND payload ? 'handLinkedStatus';
