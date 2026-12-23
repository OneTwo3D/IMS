### Push notifications for the handheld scanner, IMS side (scanners)

- Paired scanners can be sent push notifications through Firebase Cloud Messaging: new sales orders (with the order number and the order total), warnings and errors from the bell, purchase orders booked in by the 3PL (in part, then in full) and new return requests. Which types a scanner gets is chosen in the app.
- **Off by default.** It needs `FCM_SERVICE_ACCOUNT_JSON` in the server's environment and **Send notifications** in Settings > Scanners. A title prefix can mark a test server's messages. Turning it on sends nothing that already existed.
- New cron job `mobile-push`, every minute. An existing install adds it through Settings > System > Scheduler > Save & Apply.
- Scanner API: `GET` and `PUT /api/mobile/v1/push`, `POST /api/mobile/v1/push/test`, and `push` in `GET /meta`.
- Expand-only migration: `mobile_devices.push_token` (holds the Firebase Installation ID; Google has deprecated registration tokens) and the tables `mobile_device_push_types`, `push_events`, `push_deliveries`. Data retention deletes delivery records and empties event text after 30 days.
- The Xero "Payment reversal detected" notification links to the purchase order page again.
