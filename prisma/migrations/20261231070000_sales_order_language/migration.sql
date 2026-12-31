-- expand-only
-- The language an order was placed in, and the customer's wording of a line whose staff text is in English.
ALTER TABLE "sales_orders" ADD COLUMN "language" TEXT;
ALTER TABLE "sales_order_lines" ADD COLUMN "customer_description" TEXT;
