import assert from 'node:assert/strict'
import test from 'node:test'

import { SHOP_LANGUAGES } from '@/lib/domain/shop-emails/locale'
import { renderShopEmail } from '@/lib/domain/shop-emails/render'
import { EMAIL_TEMPLATES, type EmailKind } from '@/lib/domain/shop-emails/templates'
import { SAMPLE_SHOP, sampleEmails } from '@/scripts/lib/customer-text-sample-data'

const kinds = Object.keys(EMAIL_TEMPLATES) as EmailKind[]

test('every kind renders in every language, as HTML and text, the same each time, with no image and only the given links', () => {
  assert.deepEqual(kinds, ['order-confirmation', 'dispatched', 'part-shipment', 'delivered', 'refund', 'invoice', 'quotation'])
  for (const language of SHOP_LANGUAGES) {
    const data = sampleEmails(language)
    for (const kind of kinds) {
      const email = renderShopEmail(kind, language, data[kind], SAMPLE_SHOP)
      assert.deepEqual(renderShopEmail(kind, language, data[kind], SAMPLE_SHOP), email)
      assert.ok(email.subject.includes('EX-10042'), `${language} ${kind}: the subject names the order`)
      assert.ok(email.html.includes(`<html lang="${language}">`))
      assert.ok(email.text.includes(SAMPLE_SHOP.legalFooter[0]))
      assert.doesNotMatch(email.html, /<img|<script|<style|url\(|\ssrc=/i)
      for (const [, url] of email.html.matchAll(/href="([^"]*)"/g)) assert.ok(url.startsWith('https://shop.example/') || url.startsWith('https://track.example/'), url)
      assert.doesNotMatch(`${email.subject}${email.html}${email.text}`, /\{\w+\}|undefined|\bnull\b|NaN/)
    }
  }
})

const HOSTILE = '<img src=x onerror=alert(1)>"\'&'

test('every value is escaped, and none can add a line to the subject', () => {
  const email = renderShopEmail('order-confirmation', 'en', {
    ...sampleEmails('en')['order-confirmation'],
    customerName: HOSTILE,
    orderNumber: `1\r\nBcc: x@example.com`,
    items: [{ name: HOSTILE, quantity: '1' }],
    deliveryAddress: [HOSTILE],
    orderUrl: null,
  }, { ...SAMPLE_SHOP, name: HOSTILE, legalFooter: [HOSTILE], primaryColor: '"><script>' })
  assert.doesNotMatch(email.html, /<img|<script/)
  assert.equal(email.html.split('&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;').length - 1, 6, 'name, shop name twice (header and sign-off), item, address, footer')
  assert.doesNotMatch(email.subject, /[\r\n]/)
})

test('a link to a host the caller did not allow, or not https, is refused', () => {
  const data = sampleEmails('en').delivered
  for (const orderUrl of ['https://evil.example/x', 'http://shop.example/x', 'javascript:alert(1)', 'https://shop.example@evil.example/', 'https://shop.example.evil.example/', 'not a url']) {
    assert.throws(() => renderShopEmail('delivered', 'en', { ...data, orderUrl }, SAMPLE_SHOP), /link/i, orderUrl)
  }
  assert.ok(renderShopEmail('delivered', 'en', data, SAMPLE_SHOP).html.includes(`href="${data.orderUrl}"`), 'an allowed link is written as given')
})

test('an unknown language reads as English; an unknown kind or a missing figure throws', () => {
  const data = sampleEmails('en')
  assert.deepEqual(renderShopEmail('delivered', 'nl', data.delivered, SAMPLE_SHOP), renderShopEmail('delivered', null, data.delivered, SAMPLE_SHOP))
  assert.throws(() => renderShopEmail('toString' as EmailKind, 'en', data.delivered as never, SAMPLE_SHOP), /Unknown email kind/)
  assert.throws(() => renderShopEmail('refund', 'en', { ...data.refund, currency: '' }, SAMPLE_SHOP), /currency/)
})

test('a due date is printed only on an unpaid invoice', () => {
  const data = { ...sampleEmails('en').invoice, dueDate: '2027-01-31' }
  assert.doesNotMatch(renderShopEmail('invoice', 'en', data, SAMPLE_SHOP).text, /31 January 2027/)
  assert.match(renderShopEmail('invoice', 'en', { ...data, paid: false }, SAMPLE_SHOP).text, /Please pay by 31 January 2027/)
})
