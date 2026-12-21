-- expand-only
-- prisma-schema-scope-ok: db-native trigger function | reason: Prisma schema cannot represent trigger functions; this only adds DETAIL/HINT to the guard
-- Add DETAIL/HINT to the stock_movements reporting-evidence guard so a refusal says what evidence
-- was expected and what was found. CREATE OR REPLACE of the function only: the guard logic, the
-- message text and the SQLSTATE (23514) are unchanged from 20260617140000, so callers and tests
-- matching the message keep working. The trigger itself is untouched.
CREATE OR REPLACE FUNCTION assert_stock_movement_reporting_evidence()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  layers_for_product_warehouse integer;
  layers_with_matching_qty integer;
BEGIN
  IF NEW.qty <= 0 THEN
    RETURN NEW;
  END IF;

  IF NEW.type IN ('PURCHASE_RECEIPT', 'PRODUCTION_IN')
    OR (NEW.type = 'ADJUSTMENT' AND NEW."toWarehouseId" IS NOT NULL) THEN
    IF NEW."toWarehouseId" IS NULL OR NOT EXISTS (
      SELECT 1
      FROM "cost_layers" cl
      WHERE cl."productId" = NEW."productId"
        AND cl."warehouseId" = NEW."toWarehouseId"
        AND ABS(cl."receivedQty" - NEW.qty) <= 0.0001
        AND (
          (NEW.type = 'PRODUCTION_IN'
            AND NEW."referenceType" = 'ProductionOrder'
            AND NEW."referenceId" IS NOT NULL
            AND cl."production_order_id" = NEW."referenceId")
          OR
          (NEW.type = 'PURCHASE_RECEIPT'
            AND NEW."referenceType" = 'PurchaseOrder'
            AND NEW."referenceId" IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM "purchase_order_lines" pol
              WHERE pol.id = cl."poLineId"
                AND pol."poId" = NEW."referenceId"
            ))
          OR
          (NEW.type = 'ADJUSTMENT'
            AND cl."adjustment_movement_id" = NEW.id)
        )
    ) THEN
      SELECT COUNT(*),
             COUNT(*) FILTER (WHERE ABS(cl."receivedQty" - NEW.qty) <= 0.0001)
        INTO layers_for_product_warehouse, layers_with_matching_qty
      FROM "cost_layers" cl
      WHERE cl."productId" = NEW."productId"
        AND cl."warehouseId" = NEW."toWarehouseId";

      RAISE EXCEPTION
        'Inbound stock movement % (%) requires matching cost-layer evidence',
        NEW.id,
        NEW.type
        USING ERRCODE = '23514',
          DETAIL = format(
            'movementId=%s type=%s productId=%s toWarehouseId=%s qty=%s referenceType=%s referenceId=%s; expected a cost_layers row for this product and destination warehouse with receivedQty within 0.0001 of qty that is linked to this movement (PURCHASE_RECEIPT: poLineId on a line of purchase order referenceId with referenceType=PurchaseOrder; PRODUCTION_IN: production_order_id = referenceId with referenceType=ProductionOrder; ADJUSTMENT: adjustment_movement_id = movement id); found %s cost layer(s) for the product and warehouse, %s with matching receivedQty',
            NEW.id, NEW.type, NEW."productId", COALESCE(NEW."toWarehouseId", '<null>'), NEW.qty,
            COALESCE(NEW."referenceType", '<null>'), COALESCE(NEW."referenceId", '<null>'),
            COALESCE(layers_for_product_warehouse, 0), COALESCE(layers_with_matching_qty, 0)),
          HINT = 'Create the cost layer in the same transaction (the check runs at commit, so before or after the movement), and set referenceType/referenceId on the movement to the purchase order, production order or adjustment that owns the layer. An inbound movement needs a destination warehouse (toWarehouseId).';
    END IF;
  END IF;

  IF (
    NEW.type IN ('SALE_DISPATCH', 'PRODUCTION_OUT', 'PURCHASE_REVERSAL')
    OR (NEW.type = 'ADJUSTMENT' AND NEW."fromWarehouseId" IS NOT NULL)
  )
  -- Exempt ONLY the forecasting demand-history shape: a warehouse-less SALE_DISPATCH
  -- carrying a historical-import referenceType. Narrowed (not a blanket referenceType
  -- skip) so a real warehouse-backed dispatch, PRODUCTION_OUT, PURCHASE_REVERSAL, or
  -- outbound ADJUSTMENT cannot evade the COGS-evidence guard by borrowing a historical
  -- referenceType.
  AND NOT (
    NEW.type = 'SALE_DISPATCH'
    AND NEW."fromWarehouseId" IS NULL
    AND NEW."toWarehouseId" IS NULL
    AND COALESCE(NEW."referenceType", '') IN ('WcHistorical', 'WcInitialImport', 'CsvHistorical')
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "cogs_entries" ce
    WHERE ce."movementId" = NEW.id
  ) THEN
    RAISE EXCEPTION
      'Outbound stock movement % (%) requires matching COGS evidence',
      NEW.id,
      NEW.type
      USING ERRCODE = '23514',
        DETAIL = format(
          'movementId=%s type=%s productId=%s fromWarehouseId=%s toWarehouseId=%s qty=%s referenceType=%s referenceId=%s; expected at least one cogs_entries row with movementId = this movement id, found none',
          NEW.id, NEW.type, NEW."productId", COALESCE(NEW."fromWarehouseId", '<null>'),
          COALESCE(NEW."toWarehouseId", '<null>'), NEW.qty,
          COALESCE(NEW."referenceType", '<null>'), COALESCE(NEW."referenceId", '<null>')),
        HINT = 'Write the cogs_entries row for this movement in the same transaction. The check runs at commit, so the row may be written before or after the movement.';
  END IF;

  RETURN NEW;
END;
$$;
