import { notFound } from 'next/navigation'

/**
 * Where every address that no route takes is rewritten to (next.config.ts), so that the not-found page renders inside
 * the app shell. A rewrite and not a catch-all route: with `[...x]` the lint rule against `<a>` for in-app pages
 * reads every address as a page, downloads under /api included.
 */
export default function UnknownAddressPage() {
  notFound()
}
