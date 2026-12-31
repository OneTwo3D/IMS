-- Old and new sales, margin and returns figures side by side for one period. READS ONLY: it runs in a read-only transaction and rolls back.
--
--   psql "$DATABASE_URL" -v from=2026-12-01 -v to=2026-12-29 -f scripts/sql/sales-report-before-after.sql
--
-- `from` and `to` are whole London days, both included. Run it before the change is deployed to see what will move, or after.
-- "old": order date = createdAt (when IMS received the order), refund date = refundedAt, sales including duty, fees and (Sales Analytics, Customer
-- Mix) VAT and shipping. "new": the shop's order date and refund date, goods only, excluding VAT.
-- The refund's shop date needs the migration and scripts/backfill-refund-shop-dates.ts: until then "new" uses refundedAt too.
-- "new" leaves gift card lines (sales_order_lines.gift_card) out of goods and out of refunds of goods, and does not count an order of gift cards
-- only. Until that column exists and the lines are backfilled (npm run sales:gift-card-lines:backfill), a card counts as an ordinary line.
-- Cost is the BOOKED cost only; the pages also add an estimate for units not shipped yet, which is the same before and after.
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

-- A database from before the return cases has no such tables: nothing was received on one there.
SELECT to_regclass('return_case_receipts') IS NOT NULL AS has_return_cases \gset

WITH win AS (
  SELECT ((:'from'::date)::timestamp AT TIME ZONE 'Europe/London') AT TIME ZONE 'UTC' AS f,
         (((:'to'::date + 1))::timestamp AT TIME ZONE 'Europe/London') AT TIME ZONE 'UTC' AS t
),
invoiced AS (
  SELECT o.* FROM sales_orders o
  WHERE o.status::text NOT IN ('CANCELLED', 'DRAFT')
    AND (o.accounting_invoice_id IS NOT NULL OR (o."invoiceNumber" IS NOT NULL AND EXISTS (
      SELECT 1 FROM shopping_order_links l WHERE l."orderId" = o.id AND l.connector = 'woocommerce' AND l."handLinked" = false)))
),
lines AS (
  SELECT l.*,
         (l."productId" IS NULL AND (coalesce(l.wclc_fee_kind, '') <> '' OR (btrim(coalesce(l.sku, '')) = '' AND l."externalLineItemId" IS NULL))) AS is_fee,
         (l."productId" IS NULL AND coalesce(l.sku, '') ~ '^wc-[0-9]+$') AS is_deleted,
         coalesce((to_jsonb(l) ->> 'gift_card')::boolean, false) AS is_card
  FROM sales_order_lines l
),
order_figures AS (
  SELECT o.id, o."createdAt" AS old_at, coalesce(o."externalCreatedAt", o."createdAt") AS new_at,
         o."totalBase" AS total, o."taxBase" AS vat, o."shippingBase" AS shipping,
         o."totalBase" + CASE WHEN o."storeCreditAssessment" = 'ASSESSED' AND o."storeCreditForeign" > 0 AND o."fxRateToBase" > 0 THEN round(o."storeCreditForeign" / o."fxRateToBase", 4) ELSE 0 END AS total_with_credit,
         coalesce(sum(l."totalBase") FILTER (WHERE l.is_fee), 0) AS fees,
         coalesce(sum(l."totalBase") FILTER (WHERE NOT l.is_fee AND NOT l.is_card), 0) AS stored_goods,
         coalesce(sum(l."totalBase") FILTER (WHERE l.is_card), 0) AS card_lines,
         coalesce(bool_or(l.is_card), false) AND bool_and(coalesce(l.is_card OR l.is_fee, false)) AS card_only,
         coalesce(sum(l."totalBase"), 0) AS all_lines,
         coalesce(sum(l."totalBase") FILTER (WHERE l."productId" IS NOT NULL), 0) AS product_lines,
         coalesce(sum(l."totalBase") FILTER (WHERE (l."productId" IS NOT NULL OR l.is_deleted) AND NOT l.is_card), 0) AS goods_lines,
         coalesce(sum(l."cogsBase"), 0) AS cost
  FROM invoiced o LEFT JOIN lines l ON l."orderId" = o.id
  GROUP BY o.id, o."createdAt", o."externalCreatedAt", o."totalBase", o."taxBase", o."shippingBase", o."storeCreditForeign", o."storeCreditAssessment", o."fxRateToBase"
),
orders AS (
  SELECT *, total_with_credit - vat - shipping - fees - cards AS goods
  FROM (SELECT *, CASE WHEN card_only THEN total_with_credit - vat - shipping - fees ELSE card_lines END AS cards FROM order_figures) f
),
refund_lines AS (
  SELECT rl.id, rl."refundId" AS refund_id, rl."totalBase" AS amount, rl.qty,
         CASE WHEN ol.is_card THEN 'cards'
              WHEN ol.is_fee THEN 'fees'
              WHEN rl."lineKind" = 'shipping' THEN 'shipping'
              WHEN rl."lineKind" IS NULL AND rl.sales_order_line_id IS NULL AND rl."productId" IS NULL AND rl."totalBase" > 0 THEN 'shipping'
              ELSE 'goods' END AS part,
         -- The VAT of the line from stored figures only; NULL when none is stored.
         CASE WHEN rl."totalBase" = 0 OR ol.is_card THEN 0
              WHEN rl.charged_tax_foreign = 0 THEN 0
              WHEN rl.charged_tax_foreign IS NOT NULL THEN rl.charged_tax_foreign * rl."totalBase" / nullif(rl."totalForeign", 0)
              WHEN rl.posted_tax_rate IS NOT NULL THEN rl."totalBase" * rl.posted_tax_rate / (1 + rl.posted_tax_rate) END AS gross_vat
  FROM sales_order_refund_lines rl LEFT JOIN lines ol ON ol.id = rl.sales_order_line_id
),
refunds AS (
  SELECT r.id, r."orderId" AS order_id, r."totalBase" AS total, r.totals_basis AS basis,
         r."refundedAt" AS old_at, coalesce((to_jsonb(r) ->> 'shop_refunded_at')::timestamp, r."refundedAt") AS new_at,
         o."totalBase" AS order_total, o."taxBase" AS order_vat,
         coalesce((SELECT f.card_only FROM order_figures f WHERE f.id = r."orderId"), false) AS card_only,
         coalesce(sum(rl.amount) FILTER (WHERE rl.part = 'cards'), 0) AS card_refunds,
         coalesce(sum(rl.amount), 0) AS lines_total,
         coalesce(sum(rl.amount) FILTER (WHERE rl.part = 'goods'), 0) AS goods_lines,
         coalesce(sum(rl.amount - rl.gross_vat) FILTER (WHERE rl.part = 'goods'), 0) AS goods_lines_ex_vat,
         coalesce(sum(rl.gross_vat), 0) AS lines_vat,
         count(rl.id) AS line_count, count(rl.gross_vat) AS lines_with_vat
  FROM sales_order_refunds r
  JOIN sales_orders o ON o.id = r."orderId"
  LEFT JOIN refund_lines rl ON rl.refund_id = r.id
  WHERE r.deleted_at IS NULL
  GROUP BY r.id, r."orderId", r."totalBase", r.totals_basis, r."refundedAt", o."totalBase", o."taxBase"
),
converted AS (
  -- Refunds of goods excluding VAT, converted as the reports convert them; `unconverted` is what they state they could not subtract.
  SELECT *,
    CASE WHEN card_only THEN 0
         WHEN basis = 'NET' OR order_vat = 0 OR total = 0 THEN goods_lines + (total - lines_total)
         WHEN basis = 'GROSS' AND line_count > 0 AND lines_with_vat = line_count AND abs(total - lines_total) <= 0.005 THEN goods_lines_ex_vat
         WHEN basis = 'GROSS' AND order_total <> 0 AND abs(total - order_total) <= 0.005 THEN goods_lines * coalesce((order_total - order_vat - card_refunds) / nullif(order_total - card_refunds, 0), 1) + ((order_total - order_vat) - card_refunds - (lines_total - card_refunds) * coalesce((order_total - order_vat - card_refunds) / nullif(order_total - card_refunds, 0), 1))
         ELSE 0 END AS goods_ex_vat,
    CASE WHEN card_only OR basis = 'NET' OR order_vat = 0 OR total = 0 THEN 0
         WHEN basis = 'GROSS' AND line_count > 0 AND lines_with_vat = line_count AND abs(total - lines_total) <= 0.005 THEN 0
         WHEN basis = 'GROSS' AND order_total <> 0 AND abs(total - order_total) <= 0.005 THEN 0
         ELSE total - card_refunds END AS unconverted
  FROM refunds
),
old_cohort AS (SELECT o.* FROM orders o, win WHERE o.old_at >= win.f AND o.old_at < win.t),
new_cohort AS (SELECT o.* FROM orders o, win WHERE o.new_at >= win.f AND o.new_at < win.t),
old_o AS (
  SELECT count(*) AS n, sum(total) AS total, sum(vat) AS vat, sum(shipping) AS shipping, sum(all_lines) AS all_lines,
         sum(product_lines) AS product_lines, sum(cost) AS cost, sum(fees) AS fees FROM old_cohort
),
new_o AS (
  SELECT count(*) FILTER (WHERE NOT card_only) AS n, sum(cards) AS cards, sum(total_with_credit) AS total, sum(vat) AS vat, sum(shipping) AS shipping, sum(goods) AS goods,
         sum(goods - stored_goods + goods_lines) AS goods_lines, sum(cost) AS cost, sum(fees) AS fees, sum(stored_goods - goods) AS order_discount FROM new_cohort
),
old_r AS (
  SELECT coalesce(sum(c.total) FILTER (WHERE c.basis = 'NET'), 0) AS net_basis, coalesce(sum(c.total) FILTER (WHERE c.basis = 'GROSS'), 0) AS gross_basis
  FROM converted c JOIN old_cohort o ON o.id = c.order_id
),
new_r AS (
  SELECT coalesce(sum(c.goods_ex_vat), 0) AS goods, coalesce(sum(c.unconverted), 0) AS unconverted
  FROM converted c JOIN new_cohort o ON o.id = c.order_id
),
old_period_r AS (SELECT coalesce(sum(c.total), 0) AS total, count(*) AS n, coalesce(sum(c.lines_total), 0) AS lines_total FROM converted c, win WHERE c.old_at >= win.f AND c.old_at < win.t),
new_period_r AS (SELECT coalesce(sum(c.total), 0) AS total, count(*) AS n, coalesce(sum(c.goods_lines), 0) AS goods, coalesce(sum(c.lines_total), 0) AS lines_total, coalesce(sum(c.card_refunds), 0) AS cards FROM converted c, win WHERE c.new_at >= win.f AND c.new_at < win.t),
old_units AS (SELECT coalesce(sum(rl.qty), 0) AS qty FROM refund_lines rl JOIN converted c ON c.id = rl.refund_id, win WHERE c.old_at >= win.f AND c.old_at < win.t),
new_units AS (SELECT coalesce(sum(rl.qty), 0) AS qty FROM refund_lines rl JOIN converted c ON c.id = rl.refund_id, win WHERE rl.part = 'goods' AND c.new_at >= win.f AND c.new_at < win.t),
dispatched AS (
  SELECT m.qty, coalesce(sl."orderId", CASE WHEN m."referenceType" = 'SalesOrder' THEN m."referenceId" END) AS order_id
  FROM stock_movements m
  LEFT JOIN shipment_lines s ON s.id = m."shipmentLineId"
  LEFT JOIN sales_order_lines sl ON sl.id = s."lineId", win
  WHERE m.type::text = 'SALE_DISPATCH' AND m."createdAt" >= win.f AND m."createdAt" < win.t
),
shipped_orders AS (SELECT DISTINCT order_id FROM dispatched WHERE order_id IS NOT NULL),
returned AS (
\if :has_return_cases
  SELECT coalesce((SELECT sum(rc.qty) FROM return_case_receipts rc JOIN return_case_lines cl ON cl.id = rc."caseLineId" JOIN return_cases k ON k.id = cl."caseId"
                   WHERE rc."reversedAt" IS NULL AND k."orderId" IN (SELECT order_id FROM shipped_orders)), 0)
\else
  SELECT 0
\endif
       + coalesce((SELECT sum(m.qty) FROM stock_movements m WHERE m.type::text = 'RETURN_INBOUND' AND (
                     (m."referenceType" = 'SalesOrderRefund' AND m."referenceId" IN (SELECT id FROM refunds WHERE order_id IN (SELECT order_id FROM shipped_orders)))
                  OR (m."referenceType" = 'WmsReturnsInbox' AND m."referenceId" IN (SELECT id FROM wms_returns_inbox WHERE "orderId" IN (SELECT order_id FROM shipped_orders))))), 0) AS qty
),
booked_cost AS (SELECT coalesce(sum(c."totalCostBase"), 0) AS cost FROM cogs_entries c, win WHERE c."createdAt" >= win.f AND c."createdAt" < win.t)
SELECT report, measure, round(old::numeric, 2) AS old, round(new::numeric, 2) AS new
FROM (
  SELECT 1 AS k, 'Front page' AS report, 'orders' AS measure, old_o.n::numeric AS old, new_o.n::numeric AS new FROM old_o, new_o
  UNION ALL SELECT 2, 'Front page', 'net sales', old_o.all_lines - old_r.net_basis, new_o.goods - new_r.goods FROM old_o, new_o, old_r, new_r
  UNION ALL SELECT 3, 'Front page', 'refunds subtracted', old_r.net_basis, new_r.goods FROM old_r, new_r
  UNION ALL SELECT 4, 'Front page', 'refunds that could not be subtracted', old_r.gross_basis, new_r.unconverted FROM old_r, new_r
  UNION ALL SELECT 5, 'Front page', 'shipping', old_o.shipping, new_o.shipping FROM old_o, new_o
  UNION ALL SELECT 6, 'Front page', 'duty and fees charged to customers', old_o.fees, new_o.fees FROM old_o, new_o
  UNION ALL SELECT 9, 'Front page', 'gift cards sold (new: not sales)', 0, new_o.cards FROM new_o
  UNION ALL SELECT 7, 'Front page', 'booked cost', old_o.cost, new_o.cost FROM old_o, new_o
  UNION ALL SELECT 8, 'Front page', 'margin % (booked cost)',
      100 * (old_o.all_lines - old_r.net_basis - old_o.cost) / nullif(old_o.all_lines - old_r.net_basis, 0),
      100 * (new_o.goods - new_r.goods - new_o.cost) / nullif(new_o.goods - new_r.goods, 0) FROM old_o, new_o, old_r, new_r
  UNION ALL SELECT 10, 'Sales Analytics and Customer Mix', 'revenue', old_o.total, new_o.goods FROM old_o, new_o
  UNION ALL SELECT 11, 'Sales Analytics and Customer Mix', 'net revenue', old_o.total - old_r.gross_basis, new_o.goods - new_r.goods FROM old_o, new_o, old_r, new_r
  UNION ALL SELECT 12, 'Sales Analytics', 'VAT', old_o.vat, new_o.vat FROM old_o, new_o
  UNION ALL SELECT 13, 'Sales Analytics', 'order total (new: revenue + shipping + duty and fees + VAT + gift cards)', old_o.total, new_o.goods + new_o.shipping + new_o.fees + new_o.vat + new_o.cards FROM old_o, new_o
  UNION ALL SELECT 20, 'Sales Statistics and Product Profitability', 'product revenue', old_o.product_lines, new_o.goods_lines FROM old_o, new_o
  UNION ALL SELECT 30, 'Gross Margin (by dispatch date, unchanged)', 'booked cost', booked_cost.cost, booked_cost.cost FROM booked_cost
  UNION ALL SELECT 31, 'Gross Margin (by dispatch date, unchanged)', 'order discount now taken off line revenue (orders of the period)', 0, new_o.order_discount FROM new_o
  UNION ALL SELECT 32, 'Gross Margin and Returns', 'refunds of goods dated in the period', old_period_r.lines_total, new_period_r.goods FROM old_period_r, new_period_r
  UNION ALL SELECT 40, 'Returns', 'refunds', old_period_r.n, new_period_r.n FROM old_period_r, new_period_r
  UNION ALL SELECT 41, 'Returns', 'refunded total, as recorded', old_period_r.total, new_period_r.total FROM old_period_r, new_period_r
  UNION ALL SELECT 42, 'Returns', 'of which shipping, duty and fees', 0, new_period_r.lines_total - new_period_r.goods - new_period_r.cards FROM new_period_r
  UNION ALL SELECT 47, 'Returns', 'gift cards refunded', 0, new_period_r.cards FROM new_period_r
  UNION ALL SELECT 43, 'Returns', 'units (old: refunded, called returned; new: refunded)', old_units.qty, new_units.qty FROM old_units, new_units
  UNION ALL SELECT 44, 'Returns', 'units physically returned (kit parts counted singly)', NULL, returned.qty FROM returned
  UNION ALL SELECT 45, 'Returns', 'units dispatched (kit parts counted singly)', d.qty, d.qty FROM (SELECT coalesce(sum(qty), 0) AS qty FROM dispatched) d
  UNION ALL SELECT 46, 'Returns', 'return rate %', 100 * old_units.qty / nullif(d.qty, 0), 100 * least(returned.qty, d.qty) / nullif(d.qty, 0)
      FROM old_units, returned, (SELECT coalesce(sum(qty), 0) AS qty FROM dispatched) d
) x
ORDER BY k;

ROLLBACK;
