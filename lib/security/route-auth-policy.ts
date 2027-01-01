export type ApiRouteAccess =
  | 'public-webhook'
  | 'cron-secret'
  | 'authenticated'
  | 'admin'
  | 'admin-fresh'
  | 'supplier'
  | 'xero-oauth'
  | 'internal-dev-only'
  | 'mobile-device'
  | 'shop-service'

export type ApiRoutePolicyEntry = {
  access: ApiRouteAccess
  reason: string
}

export const apiRouteAuthPolicy = {
  '/api/accounting/callback': {
    access: 'xero-oauth',
    reason: 'Public accounting OAuth callback; OAuth state is consumed before connector tokens are stored.',
  },
  '/api/auth/[...nextauth]': {
    access: 'public-webhook',
    reason: 'Public Auth.js handler for login and callback flows; Auth.js owns provider-level validation.',
  },
  '/api/auth/totp': {
    access: 'authenticated',
    reason: 'Requires an existing authenticated session before verifying the TOTP challenge.',
  },
  '/api/auth/totp-setup': {
    access: 'authenticated',
    reason: 'Requires an authenticated session before setting up, verifying, or disabling TOTP.',
  },
  '/api/auth/step-up': {
    access: 'authenticated',
    reason: 'Requires an existing authenticated session; re-verifies the current user’s password (+TOTP) to issue a step-up re-auth token.',
  },
  '/api/mobile/v1/pair': {
    access: 'public-webhook',
    reason: 'Public by design: a scanner has no credential yet. It presents a one-time pairing code (10 minutes, consumed on first use, rate limited per IP) and answers 404 while mobile_api_enabled is off.',
  },
  '/api/mobile/v1/operator': {
    access: 'mobile-device',
    reason: 'Authenticated by the paired device token (mobileRoute) rather than the session cookie; PIN sign-in is rate limited per device.',
  },
  '/api/mobile/v1/app': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute, any X-Api-Version so an outdated app can update); downloads the newest scanner app APK, no file name or path from the client; no PIN.',
  },
  '/api/mobile/v1/meta': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); what the scanner needs to start: warehouses, reasons, operator.',
  },
  '/api/mobile/v1/push': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); the notification switches and push address of that scanner only.',
  },
  '/api/mobile/v1/push/test': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); sends one test notification to that scanner, rate limited.',
  },
  '/api/mobile/v1/lookup': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); product lookup by scan.',
  },
  '/api/mobile/v1/products/changes': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); catalogue sync.',
  },
  '/api/mobile/v1/products/[id]': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); one product card.',
  },
  '/api/mobile/v1/products/[id]/barcode': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); barcode attach; needs the operator PIN session.',
  },
  '/api/mobile/v1/goods-in': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); goods-in contents.',
  },
  '/api/mobile/v1/transfers/expected': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); the transfers on their way to an own warehouse; needs stock_control.transfer.',
  },
  '/api/mobile/v1/transfers/[id]': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); one transfer and what is outstanding on it; needs stock_control.transfer.',
  },
  '/api/mobile/v1/transfers/[id]/receive': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); receives a transfer into its own destination; needs stock_control.transfer.',
  },
  '/api/mobile/v1/pos/incomplete': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); what is outstanding on partly received orders, no costs; needs purchasing.',
  },
  '/api/mobile/v1/pos/lines/[poLineId]/short': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); notes a short PO line as coming later (purchasing.receive), or closes its missing units as supplier refund or written off (also purchasing.create and a PIN sign-in).',
  },
  '/api/mobile/v1/supplier-returns': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); returns goods to the supplier, needs purchasing.receive and a PIN sign-in while the scanner asks for one.',
  },
  '/api/mobile/v1/supplier-returns/sources': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); the order lines a product can be returned from, no costs; needs purchasing.receive.',
  },
  '/api/mobile/v1/moves': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); stock moves and write-offs; a write-off needs the operator PIN session.',
  },
  '/api/mobile/v1/quarantine': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); the quarantine stock and its holds; needs stock_control.',
  },
  '/api/mobile/v1/quarantine/holds': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); puts a quantity on hold; needs stock_control.adjust and books no stock.',
  },
  '/api/mobile/v1/quarantine/holds/[id]': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); ends a hold; needs stock_control.adjust and books no stock.',
  },
  '/api/mobile/v1/counts': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); open stock counts and starting one; needs stock_control.adjust.',
  },
  '/api/mobile/v1/counts/[id]': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); the lines of one stock count; needs stock_control.adjust.',
  },
  '/api/mobile/v1/counts/[id]/lines/[productId]': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); the counted figure of one line; needs stock_control.adjust and books no stock.',
  },
  '/api/mobile/v1/adjustments': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); changes the stock of one product; needs stock_control.adjust and the operator PIN session.',
  },
  '/api/mobile/v1/returns': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); books a customer return into goods-in.',
  },
  '/api/mobile/v1/returns/order': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); the returnable items of one order, with no customer data.',
  },
  '/api/mobile/v1/parcel': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); the parcel being packed for the 3PL; needs stock_control.transfer.',
  },
  '/api/mobile/v1/parcel/lines/[productId]': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); sets one product in the parcel draft; needs stock_control.transfer and books no stock.',
  },
  '/api/mobile/v1/parcel/dispatch': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); dispatches the parcel and asks for its goods-in notice; needs stock_control.transfer.',
  },
  '/api/mobile/v1/parcel/[id]/notice': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); asks again for the goods-in notice of a sent parcel; needs stock_control.transfer.',
  },
  '/api/mobile/v1/pos/expected': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); orders waiting to be received.',
  },
  '/api/mobile/v1/pos/[id]': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); one order for receiving.',
  },
  '/api/mobile/v1/pos/[id]/receive': {
    access: 'mobile-device',
    reason: 'Scanner API: authenticated by the paired device token (mobileRoute); goods receipt.',
  },
  '/api/scanner-app': {
    access: 'authenticated',
    reason: 'Download of the Android scanner app; the route requires a session holding settings.users, the permission of the Scanners page.',
  },
  '/api/scanner-app/link': {
    access: 'public-webhook',
    reason: 'Public by design: the QR code download of the scanner app to a device with no session. Requires a signed token valid for 15 minutes, made only for holders of settings.users, and serves only the newest APK.',
  },
  '/api/admin/inventory/invariants': {
    access: 'admin',
    reason: 'Inventory invariant report is restricted through requireApiAdmin.',
  },
  '/api/admin/accounting/invariants': {
    access: 'admin',
    reason: 'Accounting invariant report is restricted through requireApiAdmin.',
  },
  '/api/admin/accounting/reconciliation': {
    access: 'admin',
    reason: 'Accounting reconciliation dry-run and persisted report creation are restricted through requireApiAdmin.',
  },
  '/api/admin/accounting/reconciliation/findings/[id]': {
    access: 'admin',
    reason: 'Accounting reconciliation finding review state is restricted through requireApiAdmin.',
  },
  '/api/admin/accounting/reconciliation/runs': {
    access: 'admin',
    reason: 'Accounting reconciliation run history is restricted through requireApiAdmin.',
  },
  '/api/admin/accounting/backfill': {
    access: 'admin-fresh',
    reason: 'Accounting event backfill is restricted through requireApiAdmin, defaults to dry-run, and requires fresh admin auth before execution.',
  },
  '/api/admin/health': {
    access: 'admin',
    reason: 'Detailed operational diagnostics are restricted through requireApiAdmin.',
  },
  '/api/admin/rollout-readiness': {
    access: 'admin',
    reason: 'Production rollout readiness diagnostics are restricted through requireApiAdmin, scrub secret-like values, and use 412 for deploy precondition failures; do not use this as a load-balancer health check.',
  },
  '/api/admin/outbox': {
    access: 'admin',
    reason: 'Integration outbox inspection is restricted through requireApiAdmin and redacts connector payload secrets.',
  },
  '/api/admin/outbox/[id]/permanent-fail': {
    access: 'admin-fresh',
    reason: 'Manual integration outbox dead-letter actions are restricted through requireApiFreshAdmin and logged.',
  },
  '/api/admin/outbox/[id]/replay': {
    access: 'admin-fresh',
    reason: 'Manual integration outbox replay actions are restricted through requireApiFreshAdmin and logged.',
  },
  '/api/admin/wms/receipt-events/[id]/review': {
    access: 'admin-fresh',
    reason: 'Mintsoft receipt review inspection and approval require requireApiFreshAdmin; approval also requires a same-origin mutation header and is logged.',
  },
  '/api/backup/create': {
    access: 'admin-fresh',
    reason: 'Backup creation (a full database dump) is restricted through requireApiFreshAdmin.',
  },
  '/api/backup/restore': {
    access: 'admin-fresh',
    reason: 'Backup restore is restricted through requireApiFreshAdmin plus restore confirmation checks.',
  },
  '/api/backup/upload-remote': {
    access: 'admin-fresh',
    reason: 'Remote backup upload is restricted through requireApiFreshAdmin.',
  },
  '/api/cron/cart-checkout-recovery': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/cart-comparison': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/product-translate': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/cart-expiry': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/accounting-daily-batch': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/account-balance-snapshot': {
    access: 'cron-secret',
    reason: 'Fetches Xero Trial Balance account balance snapshots for GL variance reports; guarded by verifyCron.',
  },
  '/api/cron/accounting-fx-revaluation': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/accounting-payment-poll': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/accounting-payment-reconcile': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/accounting-sync': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/xero-tax-rate-drift': {
    access: 'cron-secret',
    reason: 'IMS↔Xero TaxRate drift detection (alert-only); guarded by verifyCron.',
  },
  '/api/cron/xero-chart-sync': {
    access: 'cron-secret',
    reason: 'Daily read-only Xero chart-of-accounts refresh; guarded by verifyCron.',
  },
  '/api/cron/activity-cleanup': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/backup': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/delivery-status': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/wc-withdrawal-sweep': {
    access: 'cron-secret',
    reason: 'o3d-d82p: durable drain of WooCommerce withdrawal suppressions; guarded by verifyCron.',
  },
  '/api/cron/product-sync-marks': {
    access: 'cron-secret',
    reason: 'Paced drain of the storefront and warehouse sync owed by products edited by CSV; guarded by verifyCron.',
  },
  '/api/cron/refund-reservation-release': {
    access: 'cron-secret',
    reason: 'o3d-67y: durable post-refund reservation-release drain; guarded by verifyCron.',
  },
  '/api/cron/mobile-push': {
    access: 'cron-secret',
    reason: 'Scanner notification pass (producer and FCM sender); guarded by verifyCron.',
  },
  '/api/cron/email-outbox': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/fx-rates': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/hs-classify': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/invariant-check': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/inventory-snapshot': {
    access: 'cron-secret',
    reason: 'Writes daily inventory snapshots; guarded by verifyCron and reports stock-level/FIFO drift.',
  },
  '/api/cron/product-lifecycle-archive': {
    access: 'cron-secret',
    reason: 'Archives exhausted EOL products after stock and incoming supply are depleted; guarded by verifyCron.',
  },
  '/api/cron/reallocation-sweep': {
    access: 'cron-secret',
    reason: 'Re-runs allocation for eligible orders left with outstanding demand; guarded by verifyCron.',
  },
  '/api/cron/recompute-product-lead-times': {
    access: 'cron-secret',
    reason: 'Recomputes Product.observedLeadTimeDays (P95 from PO receipts) for the reorder report; guarded by verifyCron.',
  },
  '/api/cron/mintsoft-bundle-verify': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/mintsoft-dispatch-sync': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/mintsoft-product-verify': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/mintsoft-returns-sync': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/mintsoft-stock-sync': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/mintsoft-webhook-sweeper': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/shopping-webhook-inbox': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/wms-order-status': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/wms-order-push': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/wms-order-reconcile': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/wms-watchdog': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/read-sync-liveness': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/invoice-documents': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/writers-check': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/reconciliation-pack': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/cron/wc-reconcile': {
    access: 'cron-secret',
    reason: 'Cron endpoint guarded by verifyCron.',
  },
  '/api/e2e/mintsoft': {
    access: 'internal-dev-only',
    reason: 'E2E fixture route; guarded by requireE2eAdminRoute and development/E2E-only environment checks.',
  },
  '/api/e2e/mintsoft/[...slug]': {
    access: 'internal-dev-only',
    reason: 'Fake Mintsoft API for E2E tests; guarded by development/E2E-only host and secret checks.',
  },
  '/api/e2e/notifications': {
    access: 'internal-dev-only',
    reason: 'E2E notification helper route; restricted to development/E2E test mode.',
  },
  '/api/export/adjustments': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with stock-control permission.',
  },
  '/api/export/analytics': {
    access: 'authenticated',
    reason: 'Requires analytics permission. Reports with customer personal data also need a fresh sign-in and export.personal_data (invoices and aging: export.personal_data.finance).',
  },
  '/api/export/inventory-ledger': {
    access: 'authenticated',
    reason: 'Requires inventory ledger report access: ADMIN, MANAGER, FINANCE, or WAREHOUSE role.',
  },
  '/api/export/inventory-costing': {
    access: 'authenticated',
    reason: 'Requires inventory costing report access: ADMIN, MANAGER, or FINANCE role. Reports with customer personal data also need export.personal_data and a fresh sign-in.',
  },
  '/api/export/stock-position': {
    access: 'authenticated',
    reason: 'Requires stock-position report access: analytics permission or WAREHOUSE role.',
  },
  '/api/export/replenishment': {
    access: 'authenticated',
    reason: 'Requires replenishment report access: ADMIN, MANAGER, or FINANCE role.',
  },
  '/api/export/sales-analytics': {
    access: 'authenticated',
    reason: 'Requires sales analytics access: ADMIN, MANAGER, or FINANCE role. Reports with customer personal data also need export.personal_data and a fresh sign-in.',
  },
  '/api/export/purchasing-analytics': {
    access: 'authenticated',
    reason: 'Requires purchasing analytics access: ADMIN, MANAGER, or FINANCE role.',
  },
  '/api/export/finance-analytics': {
    access: 'authenticated',
    reason: 'Requires finance analytics access: ADMIN or FINANCE role. AR aging and FX gain/loss also need export.personal_data.finance and a fresh sign-in.',
  },
  '/api/export/manufacturing-analytics': {
    access: 'authenticated',
    reason: 'Requires manufacturing analytics access: ADMIN, MANAGER, or FINANCE role.',
  },
  '/api/export/bom-recipes': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with manufacturing permission — it exposes every BOM '
      + 'recipe, and in ?drift=1 mode which recipes disagree with product_components.',
  },
  '/api/stock-position/filter-options': {
    access: 'authenticated',
    reason: 'Requires stock-position report access before returning bounded warehouse/category/supplier filter options.',
  },
  '/api/export/contacts': {
    access: 'authenticated',
    reason: 'Requires sales permission; the data (not the template) also needs export.personal_data and a fresh sign-in.',
  },
  '/api/export/mintsoft-sync/[jobId]': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with sync permission.',
  },
  '/api/export/products': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with inventory permission.',
  },
  '/api/export/purchase-orders': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with purchasing permission.',
  },
  '/api/export/sales': {
    access: 'authenticated',
    reason: 'Requires sales permission; the data (not the template) also needs export.personal_data and a fresh sign-in.',
  },
  '/api/export/stock-levels': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with inventory permission.',
  },
  '/api/export/supplier-products': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with purchasing permission.',
  },
  '/api/export/suppliers': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with purchasing permission.',
  },
  '/api/export/transfers': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with stock-control permission.',
  },
  '/api/health': {
    access: 'public-webhook',
    reason: 'Public minimal health endpoint for uptime checks; exposes no service diagnostics.',
  },
  '/api/import/historical-orders': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with sync permission.',
  },
  '/api/import/initial-orders': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with sync permission.',
  },
  '/api/products/csv-edit/download': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with inventory.edit permission (price columns also need inventory.prices).',
  },
  '/api/products/csv-edit/upload': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with inventory.edit permission (price columns also need inventory.prices).',
  },
  '/api/product-media': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with inventory.edit permission; 404 while product_editor_enabled is off; the file type is decided from the bytes and the storage name is chosen by the server.',
  },
  '/api/product-media/[id]': {
    access: 'authenticated',
    reason: 'Staff preview of a stored product picture or download: requires an authenticated user with inventory permission; 404 while product_editor_enabled is off; the file is found by row id, never by name.',
  },
  '/api/preview/product/[id]': {
    access: 'authenticated',
    reason: 'Staff preview of a product page from its working copy: requires an authenticated user with inventory.edit permission; 404 while product_editor_enabled is off; the page holds no script.',
  },
  '/api/credit-note/[id]': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with sales permission.',
  },
  '/api/invoice/[id]': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with sales permission.',
  },
  '/api/invoices/[id]': {
    access: 'public-webhook',
    reason: 'Public signed-URL invoice PDF endpoint; requires a valid expiring token bound to the current IMS session and client IP.',
  },
  '/api/shopping/[connector]/invoice-pdf': {
    access: 'public-webhook',
    reason: 'Public shopping customer invoice PDF handoff; requires connector plugin enablement plus a short-lived connector HMAC request from the shopping platform.',
  },
  '/api/shopping/[connector]/credit-note-pdf': {
    access: 'public-webhook',
    reason: 'Public shopping customer credit note PDF handoff; requires connector plugin enablement plus a short-lived connector HMAC request from the shopping platform, and the refund must belong to the proved order.',
  },
  '/api/manufacturing-order/[id]': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with manufacturing permission.',
  },
  '/api/notifications': {
    access: 'authenticated',
    reason: 'Requires an authenticated session and scopes notification access to the current user.',
  },
  '/api/packing-slip/[id]': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with sales permission.',
  },
  '/api/packing-slips': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with sales permission; prints only the orders named in the request (capped).',
  },
  '/api/supplier-returns/note': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with the permission to book supplier returns (purchasing.receive); prints only the returns named in the request (capped), of one supplier, without prices or costs.',
  },
  '/api/order-attachments/[kind]/[orderId]': {
    access: 'authenticated',
    reason: 'Requires an authenticated session holding the edit permission for the order type (purchasing for purchase orders, sales for sales orders) before accepting a supporting document; type and size are validated from the bytes.',
  },
  '/api/order-attachments/[kind]/[orderId]/[id]': {
    access: 'authenticated',
    reason: 'Requires an authenticated session holding the view permission (download) or edit permission (delete) for the order type; the file is found by attachment id within its own order, never by name, and served as a nosniff attachment.',
  },
  '/api/preview/document': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with settings permission.',
  },
  '/api/preview/email': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with settings permission.',
  },
  '/api/reset/code': {
    access: 'admin-fresh',
    reason: 'Database reset code issuance is restricted through requireApiFreshAdmin.',
  },
  '/api/purchase-order/[id]': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with purchasing permission; supplier-portal users are refused.',
  },
  '/api/rfq/[id]': {
    access: 'supplier',
    reason: 'Allows supplier users only for their own RFQs; non-suppliers require purchasing permission.',
  },
  '/api/sales-order/[id]': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with sales permission.',
  },
  '/api/shell/search': {
    access: 'authenticated',
    reason: 'Requires an authenticated internal user; read-only navigation search whose groups are each gated on the sales, inventory or purchasing permission.',
  },
  '/api/shell/status': {
    access: 'authenticated',
    reason: 'Requires an authenticated internal user; returns only the header status counts the role may act on.',
  },
  '/api/shopping/manual-sync': {
    access: 'admin',
    reason: 'Manual shopping connector sync is restricted through requireApiAdmin.',
  },
  '/api/upload/avatar': {
    access: 'authenticated',
    reason: 'Requires an authenticated session and updates only the current user avatar.',
  },
  '/api/upload/invoice': {
    access: 'authenticated',
    reason: 'Requires an authenticated admin, finance, or manager role before accepting invoice PDFs.',
  },
  '/api/upload/logo': {
    access: 'admin',
    reason: 'Logo upload is restricted through requireAdmin.',
  },
  '/api/uploads/branding/[filename]': {
    access: 'public-webhook',
    reason: 'Public branding asset endpoint; serves only safe image extensions from the branding upload directory.',
  },
  '/api/uploads/invoices/[filename]': {
    access: 'authenticated',
    reason: 'Requires an authenticated admin, finance, or manager role before serving uploaded invoice PDFs.',
  },
  '/api/shop/v1/carts/[id]/checkout': {
    access: 'shop-service',
    reason: 'Shop API: shop service credential (shopRoute) and the basket owner header, else 404; prices one basket, holds its stock and freezes a checkout.',
  },
  '/api/shop/v1/checkouts/[id]': {
    access: 'shop-service',
    reason: 'Shop API: shop service credential (shopRoute) and the owner header of its basket, else 404; reads the state of one checkout.',
  },
  '/api/shop/v1/checkouts/[id]/complete': {
    access: 'shop-service',
    reason: 'Shop API: shop service credential (shopRoute) and the owner header of its basket, else 404; makes the sales order of a paid checkout.',
  },
  '/api/shop/v1/checkouts/[id]/pay': {
    access: 'shop-service',
    reason: 'Shop API: shop service credential (shopRoute) and the owner header of its basket, else 404; asks the payment provider to take the amount of one checkout.',
  },
  '/api/shop/v1/payments/dummy/notify': {
    access: 'public-webhook',
    reason: 'Public: the test payment provider calls it without a credential; its HMAC signature over the raw body is verified, 404 while cart_engine_enabled is off and on a production or undeclared instance, rate limited by sender only where a trusted proxy gives the address (without one there is no limit in the IMS).',
  },
  '/api/shop/v1/carts': {
    access: 'shop-service',
    reason: 'Shop API: authenticated by the shop service credential (shopRoute), 404 while cart_engine_enabled is off; creates a basket, for a guest or for the customer the webshop names.',
  },
  '/api/shop/v1/carts/[id]': {
    access: 'shop-service',
    reason: 'Shop API: shop service credential (shopRoute) and the basket owner header, else 404; reads and changes one basket with its contact data and addresses.',
  },
  '/api/shop/v1/carts/[id]/lines': {
    access: 'shop-service',
    reason: 'Shop API: shop service credential (shopRoute) and the basket owner header, else 404; replaces the lines of one basket.',
  },
  '/api/shop/v1/carts/[id]/quote': {
    access: 'shop-service',
    reason: 'Shop API: shop service credential (shopRoute) and the basket owner header, else 404; prices one basket, which can ask billed providers, and writes nothing.',
  },
  '/api/shop/v1/meta': {
    access: 'shop-service',
    reason: 'Shop API: authenticated by the shop service credential (shopRoute), 404 while cart_engine_enabled is off; the enabled currencies and the hold time, no customer data.',
  },
  '/api/webhooks/mintsoft/asn-booked-in': {
    access: 'public-webhook',
    reason: 'Public Mintsoft webhook endpoint; verifies plugin enablement, shared signature, and fresh signed timestamp.',
  },
  '/api/webhooks/shopping/[connector]/[resource]': {
    access: 'public-webhook',
    reason: 'Public shopping webhook endpoint; dispatches to connector handlers that verify connector-specific webhook signatures.',
  },
  '/api/woocommerce/helper-plugin': {
    access: 'authenticated',
    reason: 'Requires an authenticated user with sync permission to download the helper plugin.',
  },
} as const satisfies Record<string, ApiRoutePolicyEntry>

export type ApiRoutePath = keyof typeof apiRouteAuthPolicy

export const apiRouteAccessValues = [
  'public-webhook',
  'cron-secret',
  'authenticated',
  'admin',
  'admin-fresh',
  'supplier',
  'xero-oauth',
  'internal-dev-only',
  'mobile-device',
  'shop-service',
] as const satisfies readonly ApiRouteAccess[]

export function getApiRoutePolicy(route: string): ApiRoutePolicyEntry | undefined {
  return apiRouteAuthPolicy[route as ApiRoutePath]
}
