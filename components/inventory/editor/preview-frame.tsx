import type { ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { ProductEditor } from '@/lib/domain/product-master/editor'

import { LANGUAGE_NAMES } from './editor-model'

/**
 * The saved working copy as a page (app/api/preview). The page it shows runs no script and says so in its own policy; the frame is sandboxed too, with the one token that lets the staff
 * pictures load with the session and never `allow-scripts`. Its links are dead and it lists downloads by title only, so they are offered here, outside it.
 */
export function PreviewFrame({ productId, locale, version, downloads }: { productId: string; locale: ShopLocale; version: number | null; downloads: ProductEditor['media']['items'] }) {
  return (
    <section aria-labelledby="editor-preview" className="space-y-2">
      <h2 id="editor-preview" className="text-lg font-semibold">Preview, {LANGUAGE_NAMES[locale]}</h2>
      {version === null ? <p className="text-sm text-muted-foreground">There is no saved text in {LANGUAGE_NAMES[locale]} to preview.</p> : (
        <>
          <p className="text-sm text-muted-foreground">The saved text. What is typed and not saved is not in it.</p>
          {/* A frame of its own for every address: a new address in the same frame adds an entry to the tab's history, and Back would step through old previews. */}
          <iframe
            key={`${locale}-${version}`}
            title={`Preview of the ${LANGUAGE_NAMES[locale]} page`}
            src={`/api/preview/product/${encodeURIComponent(productId)}?locale=${locale}&v=${version}`}
            sandbox="allow-same-origin"
            className="h-[32rem] w-full rounded-md border bg-white"
          />
        </>
      )}
      {downloads.length > 0 ? (
        <div>
          <h3 className="text-sm font-medium">Downloads of the preview</h3>
          <ul className="list-disc pl-5 text-sm">
            {downloads.map((item) => (
              <li key={item.id}>
                <a className="underline" download={item.name} href={`/api/product-media/${encodeURIComponent(item.id)}`}>{item.title[locale] || item.name}</a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  )
}
