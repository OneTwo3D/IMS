import Link from 'next/link'
import { ProductIdentity } from '@/components/inventory/product-identity'

interface ProductLinkProps {
  productId: string
  sku: string
  name?: string
}

export function ProductLink({ productId, sku, name }: ProductLinkProps) {
  return (
    <Link
      href={`/inventory/${productId}`}
      target="_blank"
      className={`group/pl inline-flex min-w-0 max-w-full hover:underline decoration-muted-foreground underline-offset-2${name ? ' min-w-40 sm:min-w-56' : ''}`}
    >
      <ProductIdentity name={name} sku={sku} />
    </Link>
  )
}
