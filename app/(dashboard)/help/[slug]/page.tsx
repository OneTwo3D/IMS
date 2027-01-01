import type { Metadata } from 'next'
import { notFound, redirect } from 'next/navigation'
import { requireAuth } from '@/lib/auth/server'
import { getHelpDoc, getHelpDocs } from '@/app/actions/help'
import { HelpClient } from './help-client'

export const metadata: Metadata = { title: 'Help' }

type Props = { params: Promise<{ slug: string }> }

export default async function HelpDocPage({ params }: Props) {
  // The manual is internal. Suppliers have their own page.
  if ((await requireAuth()).user.role === 'SUPPLIER') redirect('/supplier/help')
  const { slug } = await params
  const [doc, allDocs] = await Promise.all([
    getHelpDoc(slug),
    getHelpDocs(),
  ])

  if (!doc) notFound()

  return <HelpClient doc={doc} allDocs={allDocs} />
}
