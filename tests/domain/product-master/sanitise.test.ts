import assert from 'node:assert/strict'
import test from 'node:test'

import { SHORTCODE_ALLOWLIST, findShortcodes, sanitiseDescriptionHtml as clean } from '@/lib/domain/product-master/copy/sanitise'

/**
 * THE SANITISER IS A SECURITY BOUNDARY: what it returns is shown to the public. It writes a new document from tokens, so every test here states what comes OUT.
 */

test('keeps p, h2 to h4, ul, ol, li, strong, em, a[href], table, thead, tbody, tr, th, td, br, img[src, alt, width, height]', () => {
  const kept = '<h2>a</h2><h3>b</h3><h4>c</h4><p><strong>d</strong> <em>e</em><br><a href="/shop/">f</a></p>'
    + '<ul><li>g</li></ul><ol><li>h</li></ol>'
    + '<table><thead><tr><th>i</th></tr></thead><tbody><tr><td>j</td></tr></tbody></table>'
    + '<p><img src="https://example.com/a.jpg" alt="A picture" width="100" height="50"></p>'
  assert.equal(clean(kept), kept)
})

test('removes script, style, iframe, on* attributes, javascript: and data: URLs, and inline style', () => {
  assert.equal(clean('<p onclick="x()" style="color:red" class="c" id="i">t</p>'), '<p>t</p>')
  assert.equal(clean('a<script>alert(1)</script>b<style>p{}</style>c<iframe src="https://x"><p>inside</p></iframe>d'), 'abcd')
  assert.equal(clean('<a href="javascript:alert(1)">x</a>'), 'x')
  assert.equal(clean('<a href="data:text/html,<b>x</b>">y</a>'), 'y')
  assert.equal(clean('<img src="data:image/png;base64,AAAA">'), '')
  assert.equal(clean('<img src="javascript:alert(1)" onerror="alert(1)">'), '')
  assert.equal(clean('<img src="https://e.com/a.png" onerror="alert(1)" srcset="https://e.com/b.png 2x" style="x" loading="lazy">'), '<img src="https://e.com/a.png">')
})

test('the content of every dropped element goes with it', () => {
  for (const name of ['script', 'style', 'iframe', 'svg', 'math', 'template', 'noscript', 'textarea', 'title', 'xmp', 'object', 'noembed', 'noframes', 'applet', 'audio', 'video', 'canvas', 'select']) {
    assert.equal(clean(`a<${name}><p>gone</p></${name}>b`), 'ab', name)
    assert.equal(clean(`a<${name.toUpperCase()} x="1">gone</${name.toUpperCase()} >b`), 'ab', `${name} upper case`)
    assert.equal(clean(`a<${name}><p>gone`), 'a', `${name} unclosed`)
  }
  assert.equal(clean('a<plaintext>everything </plaintext><p>after'), 'a')
  assert.equal(clean('a<svg><svg></svg><p>still inside</p></svg>b'), 'ab', 'nested')
  assert.equal(clean('a<svg/>b<math />c'), 'abc', 'self-closed foreign elements open nothing')
  assert.equal(clean('a<template><template>x</template>y</template>b'), 'ab')
  assert.equal(clean('a<script>"</scripts>" x</script>b'), 'ab', 'only the script end tag ends a script')
  assert.equal(clean('a<embed src="https://e.com/x">b'), 'ab', 'a void element drops only itself')
})

test('an a[href] to another host gets rel="noopener"', () => {
  assert.equal(clean('<a href="https://example.com/x?a=1&b=2">x</a>'), '<a href="https://example.com/x?a=1&amp;b=2" rel="noopener">x</a>')
  assert.equal(clean('<a href="http://example.com">x</a>'), '<a href="http://example.com" rel="noopener">x</a>')
  assert.equal(clean('<a href="//example.com/x">x</a>'), '<a href="https://example.com/x" rel="noopener">x</a>', '//host is another host, never a site path')
  assert.equal(clean('<a href="/product/a/" rel="nofollow" target="_blank">x</a>'), '<a href="/product/a/">x</a>')
  assert.equal(clean('<a href="mailto:a@example.com">x</a>'), '<a href="mailto:a@example.com">x</a>')
  assert.equal(clean('<a href="tel:+44 20 7946 0000">x</a>'), '<a href="tel:+44%2020%207946%200000">x</a>')
})

test('a URL that is not https, http, mailto, tel or a site path loses the link and keeps the text', () => {
  for (const href of [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'jav&#x09;ascript:alert(1)', 'jav&#10;ascript:alert(1)', 'java\nscript:alert(1)', 'java\tscript:alert(1)',
    '&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)', '&#x6A;avascript:alert(1)', '&#0000106avascript:alert(1)', ' \u0001javascript:alert(1)',
    'java\u0000script:alert(1)', 'javascript&colon;alert(1)', 'java&Tab;script:alert(1)', 'vbscript:x', 'file:///etc/passwd', 'data:text/html;base64,AA', 'ftp://x',
    'relative/path', '../up', '#top', '?q=1', '', '/\\evil.com', '\\\\evil.com', 'https:\\\\evil.com', 'https:evil.com', 'https://', 'https:///x', '///evil.com', 'mailto:',
  ]) {
    assert.equal(clean(`<a href="${href}">t</a>`), 't', JSON.stringify(href))
    assert.equal(clean(`a<img src="${href}">b`), 'ab', `img ${JSON.stringify(href)}`)
  }
  assert.equal(clean('<a href="/\t/evil.com">t</a>'), '<a href="https://evil.com" rel="noopener">t</a>', 'a tab inside // does not make it a site path')
  for (const src of ['http://e.com/a.png', 'mailto:a@b', 'tel:1']) assert.equal(clean(`<img src="${src}">`), '', src)
  assert.equal(clean('<img src="/media/a.png">'), '<img src="/media/a.png">')
  assert.equal(clean('<img src="//cdn.example.com/a.png">'), '<img src="https://cdn.example.com/a.png">')
})

test('every <, >, & and quote in text and attribute values is escaped, and entities are not doubled', () => {
  assert.equal(clean('5 < 6 > 4 & "q" \'a\''), '5 &lt; 6 &gt; 4 &amp; &quot;q&quot; &#39;a&#39;')
  assert.equal(clean('&lt;script&gt;alert(1)&lt;/script&gt;'), '&lt;script&gt;alert(1)&lt;/script&gt;')
  assert.equal(clean('<img src="https://e.com/a.png" alt="x&quot; onerror=&quot;alert(1)">'), '<img src="https://e.com/a.png" alt="x&quot; onerror=&quot;alert(1)">')
  assert.equal(clean('<img src=https://e.com/a.png alt=\'"><script>\'>'), '<img src="https://e.com/a.png" alt="&quot;&gt;&lt;script&gt;">')
  assert.equal(clean('<p>&pound;5 &euro;6 &deg;C &times; &frac12; &ndash; &#8217; &#150; &nbsp;</p>'), '<p>£5 €6 °C × ½ – ’ – \u00a0</p>')
  assert.equal(clean('&unknown; &#99999999; &#0; &#xd800;'), '&amp;unknown; \ufffd \ufffd \ufffd')
})

test('nested and broken markup comes out balanced and validly nested', () => {
  assert.equal(clean('<p><strong>a<em>b</strong>c</em></p>'), '<p><strong>a<em>b</em></strong>c</p>')
  assert.equal(clean('</p></span>a</strong>'), 'a', 'end tags with nothing open')
  assert.equal(clean('<p>a<p>b'), '<p>a</p><p>b</p>')
  assert.equal(clean('<p>a<ul><li>b</ul>c</p>'), '<p>a</p><ul><li>b</li></ul>c')
  assert.equal(clean('<li>a<li>b'), '<ul><li>a</li><li>b</li></ul>')
  assert.equal(clean('<ul>a<p>b</p></ul>'), '<ul><li>a<p>b</p></li></ul>')
  assert.equal(clean('<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>'), '<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>')
  assert.equal(clean('<table><tr><td>a</table>'), '<table><tbody><tr><td>a</td></tr></tbody></table>')
  assert.equal(clean('<table>\n<td>a<td>b</table>'), '<table>\n<tbody><tr><td>a</td><td>b</td></tr></tbody></table>')
  assert.equal(clean('<table>loose<tr></tr></table>'), '<table><tbody><tr><td>loose</td></tr><tr></tr></tbody></table>')
  assert.equal(clean('<tr><td>a</td></tr>'), '\n\na')
  assert.equal(clean('<a href="/a">x<a href="/b">y</a></a>'), '<a href="/a">x</a><a href="/b">y</a>')
  assert.equal(clean('<a href="/a"><p>x</p></a>'), '<a href="/a"></a><p>x</p>')
  assert.equal(clean('<p><h2>t</p></h2>'), '<p></p><h2>t</h2>')
})

test('a dropped block element leaves a break, and another unknown element only its content', () => {
  assert.equal(clean('<div>a</div><div>b</div>'), '\na\n\nb\n')
  assert.equal(clean('<span class="x">a</span><b>b</b><font>c</font>'), 'abc')
})

test('a tag or an entity named like a property of an object is just unknown', () => {
  for (const name of ['constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(clean(`a<${name} x="1" constructor=2>b</${name}>c`), 'abc', name)
    assert.equal(clean(`&${name};`), `&amp;${name};`, name)
  }
  assert.equal(clean('&nbsp;&eacute;&szlig;&times;&yuml;&Agrave;'), '\u00a0éß×ÿÀ', 'the named entities are in their places')
})

test('unclosed tags and quotes, mixed case, comments, CDATA and declarations', () => {
  assert.equal(clean('a<p'), 'a')
  assert.equal(clean('a<a href="/x'), 'a')
  assert.equal(clean('a<a href="/x>b</a><p>c</p>'), 'a', 'an unclosed quote takes the rest')
  assert.equal(clean('<P><StRoNg>x</sTrOnG></p>'), '<p><strong>x</strong></p>')
  assert.equal(clean('<A HREF="/x" HREF="javascript:1">y</A>'), '<a href="/x">y</a>', 'the first attribute wins')
  assert.equal(clean('a<!-- <script> -->b'), 'ab')
  assert.equal(clean('a<!-->b'), 'ab')
  assert.equal(clean('a<!-- never closed <p>x'), 'a')
  assert.equal(clean('a<![CDATA[<script>alert(1)</script>]]>b'), 'ab')
  assert.equal(clean('<!DOCTYPE html><?xml x?></ x>a'), 'a')
  assert.equal(clean('< p>a'), '&lt; p&gt;a')
  assert.equal(clean('<scr\u0000ipt>x</script>y'), 'y', 'null characters are removed')
  assert.equal(clean('a\u0001\u0008b\u007f'), 'ab')
  assert.equal(clean('a\ud800b'), 'ab', 'a lone surrogate cannot be stored')
  assert.equal(clean('<p/onclick=alert(1)//>x'), '<p>x</p>')
  assert.equal(clean('<img/src="https://e.com/a.png"/onerror=alert(1)>'), '<img src="https://e.com/a.png">')
  assert.equal(clean('<img src="https://e.com/a.png" width="10%" height="999999" alt="">'), '<img src="https://e.com/a.png" alt="">')
})

test('shortcodes: only the allowlisted one is kept as text, and findShortcodes names the others', () => {
  assert.deepEqual([...SHORTCODE_ALLOWLIST], ['gswpts_table'])
  const html = '<p>[gswpts_table id="3"] [caption id="a" align="left"]<img src="https://e.com/a.png">A label[/caption] [su_button url="/x"]Go[/su_button] [gallery] [product_page id=1]</p>'
  assert.equal(clean(html), '<p>[gswpts_table id=&quot;3&quot;] <img src="https://e.com/a.png">A label Go  </p>')
  assert.deepEqual(findShortcodes(html), ['caption', 'gallery', 'product_page', 'su_button'])
  for (const text of ['[1]', '[M3]', '[mm]', '[sic]', '[see below]', '[2-3 weeks]']) assert.equal(clean(text), text, `${text} is ordinary text`)
  assert.equal(clean('[a_<span></span>b]'), '', 'a shortcode split by a dropped tag is still one')
  assert.equal(clean('[a_[b_c]d] x'), ' x', 'removing one does not leave another behind')
  assert.equal(clean('[gallery ids="1"'), '[gallery ids=&quot;1&quot;')
  assert.deepEqual(findShortcodes('<script>[gallery]</script><!-- [video] -->'), [], 'only text that would be shown')
})

test('sanitising twice changes nothing', () => {
  for (const html of ['<p>a &amp; b &lt;i&gt;</p>', '<ul>\n  <li>x</li>\n</ul>', '<div>a</div><table><tr><td>b', '&amp;lt;', '<p>&am<span></span>p;</p>', '<a href="tel:1 2">t</a>']) {
    const once = clean(html)
    assert.equal(clean(once), once, html)
  }
})

test('deep nesting is cut off and stays balanced', () => {
  for (const unit of ['<strong>', '<ul>', '<ul><li>', '<table>', '<table><tr><td>', '<em><a href="/x">']) {
    const out = clean(`${unit.repeat(500)}x`)
    let depth = 0
    let deepest = 0
    for (const [, closing, name] of out.matchAll(/<(\/?)([a-z0-9]+)/g)) {
      if (name !== 'br' && name !== 'img') depth += closing ? -1 : 1
      deepest = Math.max(deepest, depth)
    }
    assert.ok(deepest <= 50, `${unit}: depth ${deepest}`)
    assert.equal(clean(out), out, unit)
    assert.ok(out.includes('x'), unit)
    assertOnlyAllowed(out)
  }
})

test('very long input takes no quadratic time', () => {
  const size = 200_000
  for (const unit of ['<', '>', '&', '[', ']', '[a]', '[[', '<a', '<a ', '<a x=', '<a x="', '</', '</a', '<!', '<!--', '<![CDATA[', '<?', '<p>', '</p>', '<strong>', '<ul><li>', '</em>', '<svg>', '</svg>', '<script>', '&#', '&amp', '[gallery]', '<table><td>', '<div>', 'a<br>']) {
    const input = unit.repeat(Math.ceil(size / unit.length))
    const started = performance.now()
    const out = clean(input)
    const ms = performance.now() - started
    assert.ok(ms < 1000, `${JSON.stringify(unit)}: ${ms.toFixed(0)} ms`)
    assert.ok(out.length < input.length * 8 + 1000, `${JSON.stringify(unit)}: output ${out.length}`)
  }
  const mixed = `${'<strong>'.repeat(size / 16)}${'</em></tr></li>'.repeat(size / 16)}`
  const started = performance.now()
  clean(mixed)
  assert.ok(performance.now() - started < 1000, 'many end tags against a deep stack')
})

/**
 * AN INDEPENDENT READER OF THE OUTPUT. It shares no code with the sanitiser: the output must be exactly this small grammar, balanced, with each element only where HTML allows it.
 */
const FLOW = ['', 'p', 'h2', 'h3', 'h4', 'ul', 'ol', 'table', 'strong', 'em', 'a', 'br', 'img']
const PHRASING = ['', 'strong', 'em', 'a', 'br', 'img']
const CHILDREN: Record<string, string[]> = {
  root: FLOW, li: FLOW, td: FLOW, th: FLOW,
  p: PHRASING, h2: PHRASING, h3: PHRASING, h4: PHRASING, strong: PHRASING, em: PHRASING, a: PHRASING,
  ul: ['li'], ol: ['li'], table: ['thead', 'tbody'], thead: ['tr'], tbody: ['tr'], tr: ['th', 'td'],
}
const TAG = /^<(\/?)([a-z0-9]+)((?: [a-z]+="[^"<>]*")*)>/
const TEXT_ENTITY = /^&(?:amp|lt|gt|quot|#39);/

function assertOnlyAllowed(html: string): void {
  const stack: string[] = ['root']
  let i = 0
  while (i < html.length) {
    const char = html[i]
    const top = stack[stack.length - 1]
    if (char === '<') {
      const match = TAG.exec(html.slice(i, i + 5000))
      assert.ok(match, `not a tag of the grammar at ${i}: ${html.slice(i, i + 60)}`)
      const [whole, closing, name, attributes] = match
      if (closing) {
        assert.equal(attributes, '')
        assert.equal(stack.pop(), name, `unbalanced </${name}>`)
      } else {
        assert.ok(CHILDREN[top].includes(name), `<${name}> inside ${top}: ${html.slice(Math.max(0, i - 80), i + 40)}`)
        assert.ok(name === 'br' || name === 'img' || name in CHILDREN, `<${name}> is not allowed`)
        if (name === 'a') assert.ok(!stack.includes('a'), 'a inside a')
        const pairs = [...attributes.matchAll(/ ([a-z]+)="([^"]*)"/g)].map((m) => [m[1], m[2]] as const)
        assert.equal(new Set(pairs.map(([key]) => key)).size, pairs.length, 'no attribute twice')
        for (const [key, value] of pairs) {
          if (name === 'a' && key === 'href') assert.match(value, /^(?:https?:\/\/[^/\\?#\s]|mailto:\S|tel:\S|\/(?![/\\]))[^\s\\]*$/, `href ${value}`)
          else if (name === 'a' && key === 'rel') assert.equal(value, 'noopener')
          else if (name === 'img' && key === 'src') assert.match(value, /^(?:https:\/\/[^/\\?#\s]|\/(?![/\\]))[^\s\\]*$/, `src ${value}`)
          else if (name === 'img' && key === 'alt') { /* any escaped text */ } else if (name === 'img' && (key === 'width' || key === 'height')) assert.match(value, /^[0-9]{1,5}$/)
          else assert.fail(`attribute ${key} on <${name}>`)
        }
        if (name !== 'br' && name !== 'img') stack.push(name)
      }
      i += whole.length
      continue
    }
    assert.ok(char !== '>' && char !== '"' && char !== "'", `unescaped ${char} at ${i}`)
    assert.ok(char !== '&' || TEXT_ENTITY.test(html.slice(i, i + 8)), `unescaped & at ${i}`)
    if (!/[\t\n\f\r ]/.test(char)) assert.ok(CHILDREN[top].includes(''), `text inside ${top}: ${html.slice(Math.max(0, i - 80), i + 40)}`)
    i++
  }
  assert.deepEqual(stack, ['root'], 'everything is closed')
}

const FRAGMENTS = [
  '<', '>', '/', '=', '"', "'", '&', ';', '#', 'x', ' ', '\n', '\t', '\u0000', '!', '-', '[', ']', '_', 'a', 'é', '😀', '\ud800',
  '<p', '<p>', '</p>', '<ul>', '</ul>', '<ol>', '<li>', '</li>', '<table>', '</table>', '<thead>', '<tbody>', '<tr>', '</tr>', '<td>', '</td>', '<th>', '<h2>', '</h2>',
  '<strong>', '</strong>', '<em>', '</em>', '<a', ' href=', 'javascript:', 'https://', '//', 'mailto:', '/x', '</a>', '<img', ' src=', ' alt=', ' width=', '7', '<br>',
  '<div>', '</div>', '<span>', '<script>', '</script>', '<style>', '<svg>', '</svg>', '<math>', '<textarea>', '<template>', '</template>', '<iframe', '<plaintext>',
  '<constructor', '<!--', '-->', '<![CDATA[', ']]>', '&lt;', '&amp;', '&#106;', '&#x3c;', '&quot', 'onclick=', 'style=', 'srcset=', 'target=', '[gallery', '[/caption]', '[gswpts_table', 'id=',
]

test('a few thousand generated inputs: idempotent, and nothing outside the allowlist', () => {
  let seed = 0x5eed
  const random = (below: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % below
  }
  // What the run reached: without these the assertions above could hold over plain text only.
  const reached = new Map<string, number>()
  for (let run = 0; run < 5000; run++) {
    let input = ''
    for (let part = random(60); part >= 0; part--) input += FRAGMENTS[random(FRAGMENTS.length)]
    // Every other run starts inside markup that FRAGMENTS alone would seldom complete.
    if (run % 2 === 0) input = `${['<a href=https://', '<a href="/', '<img src=https://', '<table><td>', '<ul>', '<p alt=x'][random(6)]}${input}`
    const once = clean(input)
    for (const [, name] of once.matchAll(/<([a-z0-9]+)/g)) reached.set(name, (reached.get(name) ?? 0) + 1)
    try {
      assertOnlyAllowed(once)
      assert.equal(clean(once), once, 'not idempotent')
    } catch (error) {
      throw new Error(`run ${run}, input ${JSON.stringify(input)}, output ${JSON.stringify(once)}: ${(error as Error).message}`)
    }
  }
  for (const name of ['p', 'h2', 'ul', 'ol', 'li', 'strong', 'em', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'br', 'img']) assert.ok((reached.get(name) ?? 0) >= 50, `<${name}> was written ${reached.get(name) ?? 0} times`)
})
