import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { HelpClient } from '@/app/(dashboard)/help/[slug]/help-client'
import { HelpLink } from '@/components/help/help-link'
import { MINTSOFT_HELP } from '@/lib/connectors/mintsoft/help-topics'
import { EXCEPTION_SECTIONS } from '@/lib/domain/sync/exception-sections'
import { headingSlug, remarkHeadingIds } from '@/lib/help/heading-slug'
import { EXCEPTION_SECTION_HELP, HELP_TOPICS, helpHref, sectionHelp } from '@/lib/help/help-topics'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8')
/** The documents the help page serves: a file that is not in this list is "Page not found". */
const SERVED = new Set([...read('app/actions/help.ts').matchAll(/\{ slug: '([a-z0-9-]+)'/g)].map((m) => m[1]))
const DOCS = readdirSync(path.join(ROOT, 'help-docs')).filter((f) => f.endsWith('.md') && f !== 'README.md').map((f) => f.slice(0, -3))

const anchors = new Map<string, Set<string>>()
function anchorsOf(doc: string): Set<string> {
  let found = anchors.get(doc)
  if (!found) {
    // Rendered the way the help page renders it, so the ids are the ids a browser gets.
    const html = renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm, remarkHeadingIds] }, read(`help-docs/${doc}.md`)))
    found = new Set([...html.matchAll(/<h[1-6] id="([^"]*)"/g)].map((m) => m[1]))
    anchors.set(doc, found)
  }
  return found
}

function assertTarget(doc: string, anchor: string | undefined, where: string) {
  assert.ok(SERVED.has(doc), `${where}: "${doc}" is not a document the help page serves`)
  assert.ok(existsSync(path.join(ROOT, 'help-docs', `${doc}.md`)), `${where}: help-docs/${doc}.md is missing`)
  if (anchor) assert.ok(anchorsOf(doc).has(anchor), `${where}: help-docs/${doc}.md has no heading with the anchor #${anchor}`)
}

function sources(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) return entry.name === 'generated' ? [] : sources(rel)
    return /\.tsx?$/.test(entry.name) ? [rel] : []
  })
}
const SCREENS = [...sources('app'), ...sources('components')]

test('a heading anchor is the text in lower case with hyphens, and a repeat is numbered', () => {
  assert.equal(headingSlug('Backup & Restore'), 'backup--restore')
  assert.equal(headingSlug('Scanners (Settings > Scanners)'), 'scanners-settings--scanners')
  const html = renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkHeadingIds] }, '## The `Sync` [log](x.md)\n\n## The Sync log\n'))
  assert.match(html, /<h2 id="the-sync-log">/)
  assert.match(html, /<h2 id="the-sync-log-1">/)
})

test('every help link of a screen points to a served document and an existing heading', () => {
  for (const [key, target] of Object.entries(HELP_TOPICS)) assertTarget(target.doc, target.anchor, `HELP_TOPICS.${key}`)
  for (const [key, target] of Object.entries(MINTSOFT_HELP)) assertTarget(target.doc, 'anchor' in target ? target.anchor : undefined, `MINTSOFT_HELP.${key}`)
  for (const [id, target] of Object.entries(EXCEPTION_SECTION_HELP)) assertTarget(target.doc, target.anchor, `exception section ${id}`)
})

test('every /help/ address written out in a screen exists', () => {
  for (const file of SCREENS) {
    for (const match of read(file).matchAll(/["'`]\/help\/([a-z0-9-]+)(?:#([a-z0-9-]+))?["'`]/g)) {
      if (match[1] === 'releases') continue
      assertTarget(match[1], match[2], file)
    }
  }
})

test('every link from one help document to another, or to a heading, lands', () => {
  const broken: string[] = []
  for (const doc of DOCS) {
    for (const match of read(`help-docs/${doc}.md`).matchAll(/\]\((?:([a-z0-9-]+)\.md)?(?:#([^)\s]+))?\)/gi)) {
      if (!match[1] && !match[2]) continue
      try {
        assertTarget(match[1] ?? doc, match[2], `help-docs/${doc}.md`)
      } catch (error) {
        broken.push((error as Error).message)
      }
    }
  }
  assert.deepEqual(broken, [])
})

test('every listed help topic is on a screen', () => {
  const text = SCREENS.map(read).join('\n')
  for (const key of Object.keys(HELP_TOPICS)) {
    assert.match(text, new RegExp(`HELP_TOPICS\\.${key}\\b`), `HELP_TOPICS.${key} is not used`)
  }
  for (const key of Object.keys(MINTSOFT_HELP)) {
    assert.match(text, new RegExp(`MINTSOFT_HELP\\.${key}\\b`), `MINTSOFT_HELP.${key} is not used`)
  }
})

test('every section of the exception inbox shows a help link', () => {
  const dir = 'app/(dashboard)/sync/exceptions'
  const main = read(`${dir}/exceptions-client.tsx`)
  const separate = SCREENS.filter((f) => f.startsWith(`${dir}/`)).map(read).join('\n')
  assert.match(main, /helpTarget: sectionHelp\(id\)/)
  assert.match(main, /<HelpLink target=\{helpTarget\}/)
  for (const { id } of EXCEPTION_SECTIONS) {
    assert.ok(main.includes(`heading('${id}')`) || separate.includes(`sectionHelp('${id}')`), `section ${id} has no help link`)
  }
})

test('the help link is named after its topic and opens beside the screen', () => {
  const html = renderToStaticMarkup(createElement(HelpLink, { target: HELP_TOPICS.inventorySettings }))
  assert.match(html, /aria-label="Help: Inventory settings \(opens in a new tab\)"/)
  assert.match(html, /href="\/help\/settings#inventory-settings"/)
  assert.match(html, /target="_blank"/)
  assert.equal(helpHref(sectionHelp('double-postage')), '/help/warehouse#possible-double-postage-on-merged-orders')
})

test('on a narrow screen the document list is a closed disclosure above the article', () => {
  const docs = [{ slug: 'sales', title: 'Sales Orders' }, { slug: 'returns', title: 'Returns (RMA)' }]
  const html = renderToStaticMarkup(createElement(HelpClient, { doc: { ...docs[0], content: '# Sales Orders\n\n| a |\n|---|\n| b |\n\ntext\n\n| c |\n|---|\n| d |\n\n## Statuses\n\n| e |\n|---|\n| f |\n' }, allDocs: docs }))
  assert.match(html, /<div class="flex flex-col [^"]*md:flex-row/)
  assert.match(html, /<details class="[^"]*md:hidden"><summary[^>]*>.*Documentation:.*Sales Orders<svg[^>]*group-open:rotate-180" aria-hidden="true">.*<\/svg><\/summary>/)
  assert.match(html, /<nav aria-label="Documentation" class="hidden [^"]*md:block"/)
  assert.match(html, /<details class="group /)
  const tables = [...html.matchAll(/<div role="group" aria-label="([^"]*)" tabindex="0" class="overflow-x-auto"><table>/g)].map((m) => m[1])
  assert.deepEqual(tables, ['Table: Sales Orders', 'Table: Sales Orders (2)', 'Table: Statuses'])
  assert.doesNotMatch(html, /role="region"/)
  assert.match(html, /<h1 id="sales-orders">/)
})

test('the setup wizard help page lists the steps of the wizard, in order', () => {
  const wizard = read('app/(dashboard)/onboarding/onboarding-client.tsx')
  const steps = wizard.slice(wizard.indexOf('const STEPS'), wizard.indexOf('type Props'))
  const labels = [...steps.matchAll(/label: '([^']+)'/g)].map((m) => m[1])
  assert.ok(labels.length > 1)
  const rows = read('help-docs/onboarding-walkthrough.md').split('## What the wizard does')[1].split('The wizard does **not** cover')[0]
  assert.deepEqual([...rows.matchAll(/^\| (?!Step |---)([^|]+?) \|/gm)].map((m) => m[1]), labels)
})
