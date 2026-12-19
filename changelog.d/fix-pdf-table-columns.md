### PDF item tables no longer clip SKUs (documents)
- SKU and Supplier SKU columns on the purchase order, RFQ, sales order, packing slip and manufacturing order PDFs (and their Settings > Documents previews) are wider, and a value that still does not fit breaks after a "-", "_", "/" or "." onto a second line instead of being cut off with an ellipsis. The row grows to fit. Descriptions keep wrapping at word boundaries; numeric columns stay narrow and right-aligned.

Docs: none — layout-only change to PDF column widths and wrapping; no operator-facing setting or workflow changed.
