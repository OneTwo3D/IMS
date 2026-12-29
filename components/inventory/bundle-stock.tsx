/** How a bundle's figure is worked out; the tooltip everywhere it is shown. */
export const BUNDLE_FIGURE_TITLE =
  'Whole bundles that can be built from the free stock of the parts, warehouse by warehouse, in warehouses that are active and available for sale. A bundle holds no stock of its own.'

/**
 * A stock figure of a product row. A bundle's is worked out from its parts and labelled so. A variable parent's figure holds
 * only variations with stock of their own (bundles would count their parts twice); one made only of bundles shows none.
 */
export function ProductStockFigure({ row, value, unit }: {
  row: { bundleFromParts?: boolean; bundleVariantCount?: number; variantCount: number; availableStock: string }
  /** The figure to show for a product with stock of its own. */
  value: string
  unit?: string
}) {
  const suffix = unit ? ` ${unit}` : ''
  if (row.bundleFromParts) {
    return (
      <span title={BUNDLE_FIGURE_TITLE}>
        {Number(row.availableStock).toLocaleString()}{suffix} <span className="text-[10px] text-muted-foreground">from parts</span>
      </span>
    )
  }
  if (row.bundleVariantCount && row.bundleVariantCount === row.variantCount) {
    return <span className="text-muted-foreground" title="Every variation is a bundle built from parts: see each variation.">—</span>
  }
  return (
    <span className={Number(value) < 0 ? 'text-destructive' : ''}>
      {Number(value).toLocaleString()}{suffix}
      {row.bundleVariantCount ? <span className="text-[10px] text-muted-foreground" title="Bundle variations are not added in: their parts would count twice."> excl. bundles</span> : null}
    </span>
  )
}
