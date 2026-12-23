### Shop stock follows kit recipe and warehouse changes (WooCommerce)

- Saving a kit's components with a changed recipe now queues a WooCommerce stock push for the kit and the kits that contain it, instead of waiting for the daily reconcile.
- Saving or deactivating a warehouse so that its stock enters or leaves the storefront quantity now asks the reconcile for a full stock pass at its next run.
