import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { sanitiseDescriptionHtml } from '@/lib/domain/product-master/copy/sanitise'

/**
 * Tables and pictures from the toolbar of the description. What each writes must be a text the server's cleaning leaves as it is, so that saved, reloaded, previewed and published are one.
 * The keyboard and the dialog are e2e/product-editor.spec.ts.
 */
const model = () => import('@/components/inventory/editor/rich-text-model')
const same = (html: string) => assert.equal(sanitiseDescriptionHtml(html), html, 'the server would store another text')

test('a new table, its rows and columns, and the text of a cell are all as the server stores them', async () => {
  const { NEW_TABLE, parseTable, withCell, withRow, withoutRow, withColumn, withoutColumn } = await model()
  same(NEW_TABLE)
  const shape = (html: string) => parseTable(html)!.rows.map((row) => row.cells.map((cell) => `${cell.tag}:${cell.html}`).join('|'))
  assert.deepEqual(shape(NEW_TABLE), ['th:|th:', 'td:|td:'])
  const typed = withCell(withCell(NEW_TABLE, 0, 0, 'Temp'), 1, 1, '<strong>230</strong>')
  same(typed)
  assert.deepEqual(shape(typed), ['th:Temp|th:', 'td:|td:<strong>230</strong>'])
  const row = withRow(typed, 1)
  same(row)
  assert.deepEqual(shape(row), ['th:Temp|th:', 'td:|td:<strong>230</strong>', 'td:|td:'])
  // A row added under the headings is one of cells, not of headings.
  assert.deepEqual(shape(withRow(typed, 0))[1], 'td:|td:')
  const column = withColumn(typed, 0)
  same(column)
  assert.deepEqual(shape(column), ['th:Temp|th:|th:', 'td:|td:|td:<strong>230</strong>'])
  assert.equal(withoutColumn(column, 1), typed)
  assert.equal(withoutRow(row, 2), typed)
  same(withoutRow(typed, 0))
})

test('what of an imported table is not touched stays byte for byte, and a table with joined cells keeps its rows and columns', async () => {
  const { parseTable, withCell } = await model()
  const imported = sanitiseDescriptionHtml('<table><thead><tr><th colspan="2">Head</th></tr></thead><tbody>\n<tr><td><p>a</p></td><td><img src="/a.png" alt="a"></td></tr>\n<tr><td><table><tbody><tr><td>in</td></tr></tbody></table></td><td>d</td></tr></tbody></table>')
  const table = parseTable(imported)!
  assert.equal(table.regular, false)
  assert.equal(table.rows.length, 3)
  assert.deepEqual(table.rows.map((row) => row.cells.map((cell) => cell.editable)), [[true], [true, false], [false, true]])
  const next = withCell(imported, 2, 1, 'changed')
  assert.equal(next, imported.replace('<td>d</td>', '<td>changed</td>'))
  same(next)
})

test('a picture or a table goes in after the block the cursor is in, else at the end', async () => {
  const { insertBlock, splitRichText, pictureHtml, NEW_TABLE } = await model()
  const picture = pictureHtml({ src: 'https://media.example/p/1/a/x_01-960.webp', alt: 'A "blue" <square> & more' })
  same(picture)
  assert.match(picture, /^<p><img src="https:\/\/media\.example\/p\/1\/a\/x_01-960\.webp" alt="A &quot;blue&quot; &lt;square&gt; &amp; more"><\/p>$/)
  const segments = splitRichText('<p>one</p><p>two</p>')
  const after = insertBlock(segments, { segment: 0, before: '<p>one</p>', after: '<p>two</p>' }, picture)
  assert.equal(after, `<p>one</p>${picture}<p>two</p>`)
  same(after)
  const end = insertBlock(segments, null, NEW_TABLE)
  assert.equal(end, `<p>one</p><p>two</p>${NEW_TABLE}`)
  same(end)
})

test('the toolbar of the description has a table and a picture button; without a public address the picture button says why it is off', async () => {
  const { RichTextField } = await import('@/components/inventory/editor/rich-text-field')
  const field = (over: Record<string, unknown>) => renderToStaticMarkup(React.createElement(RichTextField, { label: 'Product description', value: '<p>a</p>', onChange: () => {}, ...over }))
  const picture = { id: 'm1', name: 'x_01.webp', alt: 'Front', thumb: '/api/product-media/m1', src: 'https://media.example/x_01.webp' }
  const full = field({ tables: true, pictures: [picture] })
  assert.match(full, /<button[^>]*aria-label="Insert table"/)
  assert.match(full, /<button[^>]*aria-label="Insert picture"/)
  assert.doesNotMatch(field({}), /aria-label="Insert (table|picture)"/)
  const off = field({ tables: true, pictures: [{ ...picture, src: null }] })
  assert.match(off, /no public address/)
  assert.match(off.match(/<button[^>]*aria-label="Insert picture"[^>]*>/)![0], / disabled=""/)
})

test('a table of the text is edited in its cells, with buttons for rows, columns and the table; read only it has none', async () => {
  const { RichTextField } = await import('@/components/inventory/editor/rich-text-field')
  const field = (over: Record<string, unknown> = {}) => renderToStaticMarkup(React.createElement(RichTextField, { label: 'Product description', value: '<table><tbody><tr><th>Temp</th><td>230</td></tr></tbody></table>', onChange: () => {}, tables: true, ...over }))
  const markup = field()
  assert.equal((markup.match(/role="textbox"[^>]*aria-label="Table 1, row 1, column \d"/g) ?? []).length, 2)
  for (const name of ['Add row', 'Add column', 'Remove row', 'Remove column', 'Delete table']) assert.match(markup, new RegExp(`>${name}<`))
  assert.doesNotMatch(field({ disabled: true }), />Add row</)
})

test('a row or column that holds anything is one to ask about; an empty one is not', async () => {
  const { holdsSomething } = await model()
  for (const empty of ['', '<p></p>', '<p><br></p>', ' &nbsp; ', '<p><strong> </strong></p>']) assert.equal(holdsSomething(empty), false, empty)
  for (const full of ['230', '<p>a</p>', '<img src="/a.png" alt="">', '<table><tbody><tr><td></td></tr></tbody></table>', '[gswpts_table id="1"]']) assert.equal(holdsSomething(full), true, full)
})

test('a row added under the last row of the headings goes first into the body', async () => {
  const { withRow } = await model()
  const headed = '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>c</td><td>d</td></tr></tbody></table>'
  const added = withRow(headed, 0)
  assert.equal(added, headed.replace('<tbody>', '<tbody><tr><td></td><td></td></tr>'))
  same(added)
  const alone = '<table><thead><tr><th>a</th></tr></thead></table>'
  assert.equal(withRow(alone, 0), '<table><thead><tr><th>a</th></tr></thead><tbody><tr><td></td></tr></tbody></table>')
  same(withRow(alone, 0))
  // Between two rows of headings it stays with them.
  const two = '<table><thead><tr><th>a</th></tr><tr><th>b</th></tr></thead></table>'
  assert.equal(withRow(two, 0), two.replace('<tr><th>b', '<tr><td></td></tr><tr><th>b'))
})

test('a table whose rows have no cells keeps its rows and columns, so that no button throws', async () => {
  const { parseTable } = await model()
  const bare = '<table><tbody><tr></tr></tbody></table>'
  same(bare)
  assert.equal(parseTable(bare)!.regular, false)
  const { RichTextField } = await import('@/components/inventory/editor/rich-text-field')
  const markup = renderToStaticMarkup(React.createElement(RichTextField, { label: 'Product description', value: bare, onChange: () => {}, tables: true }))
  for (const name of ['Add row', 'Add column', 'Remove row', 'Remove column']) assert.match(markup.match(new RegExp(`<button[^>]*aria-label="${name}, Table 1"[^>]*>`))![0], / disabled=""/)
})

test('a block goes in after the whole run of text the cursor is in, not after one word of it', async () => {
  const { endOfRun } = await model()
  // Hello <strong>big</strong> world, with the cursor in "Hello ".
  assert.equal(endOfRun(['#text', 'STRONG', '#text'], 0), 3)
  assert.equal(endOfRun(['#text', 'A', 'BR', '#text', 'P', '#text'], 1), 4)
  assert.equal(endOfRun(['P', '#text'], 0), 1)
  for (const block of ['H2', 'H3', 'H4', 'UL', 'OL', 'P', 'DIV', 'TABLE', 'BLOCKQUOTE', 'PRE', 'HR', 'FIGURE']) assert.equal(endOfRun(['#text', block], 0), 1, block)
})

test('a picture in the text with a button to take it out does not say it is changed only in the source view', async () => {
  const { RichTextField } = await import('@/components/inventory/editor/rich-text-field')
  const value = '<p><img src="https://media.example/x.webp" alt="Front"></p>'
  const field = (over: Record<string, unknown> = {}) => renderToStaticMarkup(React.createElement(RichTextField, { label: 'Product description', value, onChange: () => {}, pictures: [], ...over }))
  assert.match(field(), /Picture in the text/)
  assert.doesNotMatch(field(), /changed only in the source view/)
  assert.match(field({ disabled: true }), /changed only in the source view/)
})
