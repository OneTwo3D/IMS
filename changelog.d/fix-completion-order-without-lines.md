### A completed store order with no lines is listed once instead of retried

- When WooCommerce marks an order completed and the IMS order has no lines, IMS now accepts the notification and lists the order under Sync > Exceptions. Before, it answered with an error and was sent again up to the retry limit after every save of the order.
- The order is not marked shipped. Add its lines with Edit order and send the completion again, or cancel it. Warehouse despatches of such an order behave as before.
