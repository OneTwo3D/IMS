### Generate Variants adds only missing combinations, and a product delete is all or nothing (inventory)

- **Generate Variants** no longer creates the same combinations again under new SKUs. It reads each existing child's combination from its name, whatever its status, creates only the missing ones, and lists the children whose names it could not match so they can be checked.
- Bulk **Delete** and **Delete Variant** now delete each product in one transaction. A product that other records still use (a kit component, a bill of materials, a production order and so on) is skipped as **in use** with its stock and supplier rows intact, the other products are still deleted, and each deletion is written to the activity log.
