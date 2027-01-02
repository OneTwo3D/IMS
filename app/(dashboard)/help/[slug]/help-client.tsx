'use client'

import type { ComponentPropsWithoutRef } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { remarkHeadingIds } from '@/lib/help/heading-slug'
import type { HelpDoc } from '@/app/actions/help'

function rewriteHelpHref(href: string | undefined): string | undefined {
  if (!href) return href
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href
  if (href.startsWith('//') || href.startsWith('#') || href.startsWith('/')) return href
  const match = href.match(/^(?:\.\/)?([a-z0-9-]+)\.md(#.*)?$/i)
  if (!match) return href
  const [, slug, anchor = ''] = match
  return `/help/${slug}${anchor}`
}

type HelpMarkdownLinkProps = ComponentPropsWithoutRef<'a'> & { node?: unknown }

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function HelpMarkdownLink({ href, children, node, ...props }: HelpMarkdownLinkProps) {
  const rewritten = rewriteHelpHref(href)
  if (rewritten && rewritten.startsWith('/help/')) {
    return <Link href={rewritten} {...props}>{children}</Link>
  }
  return <a href={rewritten} {...props}>{children}</a>
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function HelpMarkdownTable({ node, 'aria-label': label, ...props }: ComponentPropsWithoutRef<'table'> & { node?: unknown }) {
  // A wide table scrolls inside its own named group (not a landmark), not the whole page; it takes focus so a
  // keyboard can scroll it. The name comes from remarkHeadingIds.
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <div role="group" aria-label={label} tabIndex={0} className="overflow-x-auto">
      <table {...props} />
    </div>
  )
}

type Props = {
  doc: HelpDoc
  allDocs: { slug: string; title: string }[]
}

function DocLinks({ allDocs, pathname }: { allDocs: Props['allDocs']; pathname: string }) {
  return allDocs.map((d) => {
    const href = `/help/${d.slug}`
    const isActive = pathname === href
    return (
      <Link
        key={d.slug}
        href={href}
        aria-current={isActive ? 'page' : undefined}
        className={cn(
          'block px-3 py-1.5 text-sm rounded-md transition-colors',
          isActive
            ? 'bg-accent text-accent-foreground font-medium'
            : 'text-muted-foreground hover:bg-muted hover:text-foreground',
        )}
      >
        {d.title}
      </Link>
    )
  })
}

export function HelpClient({ doc, allDocs }: Props) {
  const pathname = usePathname()

  return (
    <div className="flex flex-col gap-4 max-w-6xl md:flex-row md:gap-6">
      {/* Below md the list is a closed disclosure above the article, so the article keeps the full width. */}
      {/* Keyed by document, so that choosing one closes the list again. */}
      <details key={doc.slug} className="group rounded-md border md:hidden">
        <summary className="flex min-h-10 cursor-pointer items-center gap-2 px-3 py-2 text-sm font-medium">
          <span className="text-muted-foreground">Documentation:</span> {allDocs.find((d) => d.slug === doc.slug)?.title ?? doc.title}
          {/* The flex layout removes the browser's own marker, so this shows that the list opens. */}
          <ChevronDown aria-hidden="true" className="ml-auto size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
        </summary>
        <nav aria-label="Documentation" className="border-t p-1">
          <DocLinks allDocs={allDocs} pathname={pathname} />
        </nav>
      </details>

      {/* Sidebar nav */}
      <nav aria-label="Documentation" className="hidden w-48 shrink-0 space-y-1 sticky top-6 self-start md:block">
        <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">Documentation</h2>
        <DocLinks allDocs={allDocs} pathname={pathname} />
      </nav>

      {/* Content */}
      <article className="flex-1 min-w-0 break-words">
        <div className="prose prose-sm dark:prose-invert max-w-none
          prose-headings:scroll-mt-20
          prose-headings:font-semibold
          prose-h1:text-2xl prose-h1:mb-4 prose-h1:pb-2 prose-h1:border-b
          prose-h2:text-xl prose-h2:mt-8 prose-h2:mb-3
          prose-h3:text-base prose-h3:mt-6 prose-h3:mb-2
          prose-p:text-sm prose-p:leading-relaxed
          prose-li:text-sm
          prose-code:text-xs prose-code:bg-zinc-900 prose-code:text-zinc-100 prose-code:px-1.5 prose-code:py-0.5 prose-code:rounded dark:prose-code:bg-zinc-800 dark:prose-code:text-zinc-200
          prose-pre:bg-zinc-900 prose-pre:text-zinc-100 prose-pre:text-xs prose-pre:rounded-lg prose-pre:p-4 dark:prose-pre:bg-zinc-800 dark:prose-pre:text-zinc-200
          prose-table:text-sm
          prose-th:text-left prose-th:px-3 prose-th:py-2 prose-th:bg-muted/50 prose-th:font-medium prose-th:text-muted-foreground
          prose-td:px-3 prose-td:py-2 prose-td:border-t
          prose-a:text-primary prose-a:no-underline hover:prose-a:underline
          prose-strong:font-semibold
          prose-hr:my-6
        ">
          <Markdown remarkPlugins={[remarkGfm, remarkHeadingIds]} components={{ a: HelpMarkdownLink, table: HelpMarkdownTable }}>{doc.content}</Markdown>
        </div>
      </article>
    </div>
  )
}
