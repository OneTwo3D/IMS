/**
 * How a product is named on screen: the NAME first, bold and in the larger font, then the SKU below it,
 * smaller. No runtime imports, so server and client components can both use it.
 *
 * A column that shows the SKU alone (no name) keeps the small SKU style, so it never outranks a name
 * column beside it. The name wraps instead of being cut, and stops growing at a maximum width, so a long
 * name cannot push number columns off the screen.
 */

export const PRODUCT_NAME_CLASS = 'text-sm font-semibold text-foreground break-words'
export const PRODUCT_SKU_CLASS = 'font-mono text-xs font-normal text-muted-foreground break-all'
/** The SKU when it is all the cell shows. */
export const PRODUCT_SKU_ONLY_CLASS = 'font-mono text-xs font-medium whitespace-nowrap'

type ProductIdentityProps = {
  name?: string | null
  sku?: string | null
  className?: string
}

export function ProductIdentity({ name, sku, className }: ProductIdentityProps) {
  if (!name) return <span className={className ? `${PRODUCT_SKU_ONLY_CLASS} ${className}` : PRODUCT_SKU_ONLY_CLASS}>{sku}</span>
  return (
    <span className={`flex min-w-0 max-w-md flex-col whitespace-normal text-left leading-snug${className ? ` ${className}` : ''}`}>
      <span className={PRODUCT_NAME_CLASS}>{name}</span>
      {sku ? <span className={PRODUCT_SKU_CLASS}>{sku}</span> : null}
    </span>
  )
}
