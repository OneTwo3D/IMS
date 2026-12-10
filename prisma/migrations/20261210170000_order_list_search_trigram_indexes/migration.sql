-- prisma-schema-scope-ok: db-native trigram indexes | reason: Prisma schema cannot represent pg_trgm operator-class indexes or expression GIN indexes
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS sales_orders_order_number_trgm_idx
  ON sales_orders USING gin ("orderNumber" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS sales_orders_external_order_number_trgm_idx
  ON sales_orders USING gin ("externalOrderNumber" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS sales_orders_customer_name_trgm_idx
  ON sales_orders USING gin ("customerName" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS sales_orders_customer_email_trgm_idx
  ON sales_orders USING gin ("customerEmail" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS sales_orders_tracking_number_trgm_idx
  ON sales_orders USING gin ("trackingNumber" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS sales_order_lines_sku_trgm_idx
  ON sales_order_lines USING gin ("sku" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS shipments_tracking_number_trgm_idx
  ON shipments USING gin ("trackingNumber" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS shopping_order_links_external_order_number_trgm_idx
  ON shopping_order_links USING gin ("externalOrderNumber" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS shopping_order_links_external_order_id_trgm_idx
  ON shopping_order_links USING gin ("externalOrderId" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS purchase_orders_reference_trgm_idx
  ON purchase_orders USING gin ("reference" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS purchase_orders_supplier_ref_trgm_idx
  ON purchase_orders USING gin ("supplierRef" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS purchase_orders_tracking_number_trgm_idx
  ON purchase_orders USING gin ("trackingNumber" gin_trgm_ops);
