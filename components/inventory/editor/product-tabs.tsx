/**
 * The two tabs of a product: its stock and cost page, and what customers see. PLAIN LINKS, not the router's: the editor's page is sent with a content policy of its own (it frames the
 * preview), and only a full load brings it.
 */
export function ProductTabs({ productId, current }: { productId: string; current: 'product' | 'editor' }) {
  const tabs = [
    { key: 'product', href: `/inventory/${productId}`, label: 'Product' },
    { key: 'editor', href: `/inventory/${productId}/editor`, label: 'Webshop page' },
  ]
  return (
    <nav aria-label="Product pages" className="flex gap-1 border-b">
      {tabs.map((tab) => (
        <a
          key={tab.key}
          href={tab.href}
          aria-current={tab.key === current ? 'page' : undefined}
          className="inline-flex min-h-9 items-center rounded-t-md border-b-2 border-transparent px-3 text-sm aria-[current=page]:border-primary aria-[current=page]:font-semibold"
        >
          {tab.label}
        </a>
      ))}
    </nav>
  )
}
