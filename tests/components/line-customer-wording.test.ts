import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { mountClientComponent } from '../fixtures/render-client-component.ts'

/**
 * THE LANGUAGE BUTTON on a line of the order page: a native button (so Tab reaches it and Enter and Space press it) with a name a screen reader
 * can say, which shows and hides the customer's wording. Rendered without a browser; the page wiring is pinned against the page source.
 */
const PROPS = { language: 'de', text: 'Werkzeugkopfplatine', lineText: 'Toolhead board' }

async function load() {
  return (await import('../../components/sales/line-customer-wording.tsx')).LineCustomerWording
}
const buttonTag = (html: string) => html.match(/<button[^>]*>/)![0]

test('closed: a keyboard-reachable button labelled with the language and the line; the wording is not shown', async () => {
  const html = renderToStaticMarkup(createElement(await load(), PROPS))
  const button = buttonTag(html)
  assert.match(button, /type="button"/)
  assert.doesNotMatch(button, /tabindex|disabled|role=/, 'nothing takes it out of the tab order or changes what it is')
  assert.match(button, /focus-visible:outline/, 'the focus is visible')
  assert.match(button, /aria-expanded="false"/)
  assert.doesNotMatch(button, /aria-controls/, 'no id is named that is not on the page')
  assert.match(button, /aria-label="Show the customer&#x27;s wording \(German\) of Toolhead board"/)
  assert.match(html, />de<\/button>/)
  assert.doesNotMatch(html, /Werkzeugkopfplatine/)
})

test('pressed: the wording is shown in its language and named by the button; pressed again it is hidden', async () => {
  const mounted = mountClientComponent(await load(), PROPS)
  await mounted.click(mounted.render().controls[0])
  const open = mounted.render()
  const button = buttonTag(open.html)
  assert.match(button, /aria-expanded="true"/)
  assert.match(button, /aria-label="Hide the customer&#x27;s wording \(German\) of Toolhead board"/)
  const controls = button.match(/aria-controls="([^"]+)"/)![1]!
  assert.ok(open.html.includes(`<span id="${controls}" lang="de"`), open.html)
  assert.match(open.html, />Werkzeugkopfplatine<\/span>/)

  await mounted.click(open.controls[0])
  assert.doesNotMatch(mounted.render().html, /Werkzeugkopfplatine/)
})

test('the order page shows the button only on a line with its own wording, and the language once when it is not English', () => {
  const page = readFileSync('app/(dashboard)/sales/[id]/so-detail-client.tsx', 'utf8')
  assert.match(page, /\{line\.customerDescription && <LineCustomerWording language=\{so\.language\} text=\{line\.customerDescription\} lineText=\{line\.description\} \/>\}/)
  assert.equal(page.match(/<LineCustomerWording /g)!.length, 1)
  assert.match(page, /\{!isEnglishOrderLanguage\(so\.language\) && \(/)
  assert.equal(page.match(/\{orderLanguageName\(so\.language\)\}/g)!.length, 1)
})
