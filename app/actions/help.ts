'use server'

import { access, readFile } from 'fs/promises'
import path from 'path'
import { auth } from '@/lib/auth'
import { sessionAccessDenial } from '@/lib/auth/session-state'
import { hasPermission } from '@/lib/permissions'

export type HelpDoc = {
  slug: string
  title: string
  content: string
}

const DOCS_DIR = path.join(process.cwd(), 'help-docs')

const HELP_DOCS = [
  { slug: 'getting-started', title: 'Getting Started' },
  { slug: 'onboarding-walkthrough', title: 'Setup Wizard Walkthrough' },
  { slug: 'glossary', title: 'Glossary' },
  { slug: 'troubleshooting', title: 'Troubleshooting' },
  { slug: 'dashboard', title: 'Dashboard' },
  { slug: 'inventory', title: 'Inventory Management' },
  { slug: 'products', title: 'Products: Edit by CSV' },
  { slug: 'stock-control', title: 'Stock Control' },
  { slug: 'purchasing', title: 'Purchasing' },
  { slug: 'sales', title: 'Sales Orders' },
  { slug: 'cart-test-quote', title: 'Cart test quote' },
  { slug: 'cart-comparison', title: 'Cart comparison' },
  { slug: 'cart-engine', title: 'Cart engine: webshop checkouts' },
  { slug: 'returns', title: 'Returns (RMA)' },
  { slug: 'customers', title: 'Customers' },
  { slug: 'manufacturing', title: 'Manufacturing' },
  { slug: 'warehouse', title: 'Warehouse' },
  { slug: 'analytics', title: 'Analytics & Reports' },
  { slug: 'settings', title: 'Settings' },
  { slug: 'user-management', title: 'User Management & Security' },
  { slug: 'erasure', title: 'Personal-data Erasure' },
  { slug: 'documents-email', title: 'Documents & Email' },
  { slug: 'activity-log', title: 'Activity Log' },
  { slug: 'woocommerce', title: 'WooCommerce Integration' },
  { slug: 'xero-sync', title: 'Xero Accounting Sync' },
  { slug: 'supplier-portal', title: 'Supplier Portal' },
] as const

function extractTitle(content: string, slug: string): string {
  const match = content.match(/^#\s+(.+)$/m)
  return match?.[1] ?? HELP_DOCS.find((doc) => doc.slug === slug)?.title ?? slug
}

/** These are callable from any browser, so the limit is here and not only on the pages: a supplier reads the supplier page only. */
async function readableDocs(): Promise<ReadonlyArray<(typeof HELP_DOCS)[number]>> {
  const session = await auth()
  if (sessionAccessDenial(session?.user) || !session?.user) return []
  if (hasPermission(session.user.role, 'internal')) return HELP_DOCS
  return session.user.role === 'SUPPLIER' ? HELP_DOCS.filter((doc) => doc.slug === 'supplier-portal') : []
}

export async function getHelpDocs(): Promise<{ slug: string; title: string }[]> {
  const docs = await Promise.all(
    (await readableDocs()).map(async (doc) => {
      try {
        await access(path.join(DOCS_DIR, `${doc.slug}.md`))
        return doc
      } catch {
        return null
      }
    }),
  )
  return docs.filter(Boolean) as { slug: string; title: string }[]
}

export async function getHelpDoc(slug: string): Promise<HelpDoc | null> {
  try {
    const safeName = slug.replace(/[^a-zA-Z0-9-]/g, '')
    if (!(await readableDocs()).some((doc) => doc.slug === safeName)) {
      return null
    }
    const filePath = path.join(DOCS_DIR, `${safeName}.md`)
    const content = await readFile(filePath, 'utf-8')
    return {
      slug: safeName,
      title: extractTitle(content, safeName),
      content,
    }
  } catch {
    return null
  }
}
