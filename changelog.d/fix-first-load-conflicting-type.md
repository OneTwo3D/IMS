### First load: a name listed twice with different KIT/BOM types is refused (fix)
- `sku-name-overrides`: when one product name is listed twice with the same SKU but a different type (blank, `KIT` or `BOM`), the later row is now REJECTED as `CONFLICTING_TYPE_OVERRIDE` and the run is refused, instead of being excluded as a harmless `DUPLICATE_ROW` that silently dropped the KIT/BOM declaration. A repeat with the same SKU and type is still a duplicate.
- The first-load CLI now applies only the SKU-by-name rows the report accepts (a blank reason or a type other than KIT/BOM is skipped) and NFC-normalises the SKU like the report, so the CLI and the report agree.
- The input spec no longer says the override supplies the SKU only.
