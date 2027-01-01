import type { Metadata } from 'next'
import { notFound, redirect } from 'next/navigation'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { requireAuth } from '@/lib/auth/server'
import { getHelpDoc } from '@/app/actions/help'
import { getSupplierPortalBranding } from '@/lib/domain/purchasing/supplier-portal-branding'

export const metadata: Metadata = { title: 'Help' }

export default async function SupplierHelpPage() {
  const session = await requireAuth()
  if (session.user.role !== 'SUPPLIER') redirect('/dashboard')

  const [doc, branding] = await Promise.all([getHelpDoc('supplier-portal'), getSupplierPortalBranding(session.user.supplierId)])
  if (!doc) notFound()

  return (
    <div className="max-w-2xl space-y-4">
      <article className="prose prose-sm dark:prose-invert max-w-none break-words [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:mt-5 [&_h2]:text-lg [&_h2]:font-semibold [&_p]:mt-2 [&_ul]:mt-2 [&_ul]:list-disc [&_ul]:pl-5">
        <Markdown remarkPlugins={[remarkGfm]}>{doc.content}</Markdown>
      </article>
      {branding.contactEmail && (
        <p className="text-sm">
          Questions? Write to{' '}
          <a href={`mailto:${branding.contactEmail}`} className="text-primary underline underline-offset-2">{branding.contactEmail}</a>.
        </p>
      )}
    </div>
  )
}
