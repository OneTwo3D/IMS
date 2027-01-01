import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'

// package.json overrides the glob that the Sentry build plugin gets. The plugin calls glob's `Ignore`
// class with its own path objects that carry only `fullpath()` and `relative()`, so a newer glob can
// break the source-map upload in `next build` (glob 15.0.17 throws `isDirectory is not a function`).
// CI builds without an upload token, so nothing else runs this code path.
const requireFromHere = createRequire(import.meta.url)
const { createUploadFilter } = requireFromHere(
  path.resolve('node_modules/@sentry/bundler-plugins/build/cjs/core/upload-filter.js'),
) as {
  createUploadFilter: (options: {
    sourcemaps: { assets: string[]; ignore: string[] }
  }) => (filePath: string) => boolean
}

test('the Sentry source-map upload filter works with the installed glob', () => {
  const matches = createUploadFilter({
    sourcemaps: { assets: ['.next/**/*.js'], ignore: ['**/node_modules/**'] },
  })

  assert.equal(matches('.next/static/chunks/a.js'), true)
  assert.equal(matches('.next/static/b.css'), false)
  assert.equal(matches('.next/node_modules/dep/index.js'), false)
})
