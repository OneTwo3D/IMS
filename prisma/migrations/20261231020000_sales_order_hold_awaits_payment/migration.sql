-- expand-only
-- Why an order is on hold, where IMS knows it was for its payment: set by the storefront import that creates an unpaid bank-transfer
-- or cheque order on hold, and cleared by ANY later change of status, so a hold anybody places afterwards carries no such mark.
-- A return case releases an order that was on hold before it only when the mark is still there. Existing orders have none.
ALTER TABLE "sales_orders" ADD COLUMN "holdAwaitsPaymentSince" TIMESTAMP(3);

CREATE FUNCTION clear_hold_awaits_payment() RETURNS trigger AS $$
BEGIN
  NEW."holdAwaitsPaymentSince" := NULL;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER sales_orders_clear_hold_awaits_payment
  BEFORE UPDATE OF "status" ON "sales_orders"
  FOR EACH ROW
  WHEN (OLD."status" IS DISTINCT FROM NEW."status" AND OLD."holdAwaitsPaymentSince" IS NOT NULL)
  EXECUTE FUNCTION clear_hold_awaits_payment();
