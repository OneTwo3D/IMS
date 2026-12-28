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
  assert.equal(clean('<p><strong>a<em>b</strong>c</em></p>'), '<p><strong>a<em>b</em></strong><em>c</em></p>')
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
  assert.equal(clean('<a href="/a"><p>x</p></a>'), '<p><a href="/a">x</a></p>')
  assert.equal(clean('<p><h2>t</p></h2>'), '<p></p><h2>t</h2>')
})

test('a dropped block element leaves a break, and another unknown element only its content', () => {
  assert.equal(clean('<div>a</div><div>b</div>'), '\na\n\nb\n')
  assert.equal(clean('<span class="x">a</span><u>b</u><font>c</font>'), 'abc')
  assert.equal(clean('<section>d</section>'), '\nd\n')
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

test('square brackets that are not a shortcode stay exactly as written: printer configuration', () => {
  const config = '<p>[stepper_z]</p><p>[tmc2209 stepper_x]</p><p>[output_pin fan]</p><p>[temperature_sensor x]</p><p>[neopixel x]</p><p>[display]</p>'
  assert.equal(clean(config), config)
  const pre = '<pre>[stepper_z]\n  step_pin: PF11\n[tmc2209 stepper_x]\nrun_current: 0.8\n\n[output_pin fan]\n</pre>'
  assert.equal(clean(pre), pre)
  for (const text of ['[1]', '[M3]', '[mm]', '[sic]', '[see below]', '[2-3 weeks]', '[pre-order]', '[a-b]', '[su_button url=x]', '[unknown]a[/unknown]', '[/stepper]', '[[x]]', '[ gallery ]', '[gallery-item]']) {
    assert.equal(clean(text), text, `${text} is ordinary text`)
  }
  assert.deepEqual(findShortcodes(config + pre), { removed: [], unknown: [] })
})

test('a shortcode is recognised by its name: the registered ones are removed in every form, their content stays', () => {
  const names = ['audio', 'caption', 'wp_caption', 'embed', 'gallery', 'playlist', 'video', 'add_to_cart', 'add_to_cart_url', 'best_selling_products', 'featured_products', 'product', 'product_attribute', 'product_categories', 'product_category', 'product_page', 'products', 'recent_products', 'related_products', 'sale_products', 'top_rated_products', 'shop_messages', 'woocommerce_cart', 'woocommerce_checkout', 'woocommerce_messages', 'woocommerce_my_account', 'woocommerce_order_tracking']
  for (const name of names) {
    assert.equal(clean(`a[${name}]b[/${name}]c[${name}/]d[${name} /]e[${name} id="1" x]f`), 'abcdef', name)
    assert.equal(clean(`[${name.toUpperCase()}]`), `[${name.toUpperCase()}]`, 'WordPress registers names in one case')
    assert.deepEqual(findShortcodes(`[${name}]`), { removed: [name], unknown: [] })
  }
  assert.deepEqual([...SHORTCODE_ALLOWLIST], ['gswpts_table'])
  assert.equal(clean('<p>[gswpts_table id="3"]</p>'), '<p>[gswpts_table id=&quot;3&quot;]</p>')
  assert.equal(clean('[GSWPTS_Table] [Product name] [Video] [video-x] [products_x] [product2]'), '[GSWPTS_Table] [Product name] [Video] [video-x] [products_x] [product2]')
  assert.deepEqual(findShortcodes('[gswpts_table id="3"] [Gallery] [products]'), { removed: ['products'], unknown: [] })
})

test('a name ends at any character that is not a letter, digit, _ or -; further names are literal; a quoted value may hold ]', () => {
  for (const written of ['[gallery=1]', '[gallery:x]', '[gallery,1]', '[gallery/ x]', '[gallery.x]', '[gallery"]', '[gallery ids="[1]"]', "[gallery title='a]b' x=\"[\"]", '[gallery a = "]" /]', '[gallery ids="[video]"]', '[/gallery =]']) {
    assert.equal(clean(`a${written}b`), 'ab', written)
  }
  assert.equal(clean('a[gallery title="x] b'), 'a b', 'a quote that is never closed is an ordinary character')
  assert.equal(clean('[gallery a="] [stepper_z] x'), ' [stepper_z] x')
  assert.equal(clean('[tmc2209 a="]"]'), '[tmc2209 a=&quot;]&quot;]', 'only a known name')
  assert.equal(clean('a[my.code x]b[/my.code]c[myXcode]d[a+(b)]e[my.code2]', ['my.code', 'a+(b)', '']), 'abc[myXcode]de[my.code2]')
  assert.deepEqual(findShortcodes('[my.code]', ['my.code']), { removed: ['my.code'], unknown: [] })
})

test('the shortcode check reads the address as it is written', () => {
  for (const gap of ['&#10;', '\n', '\t', '\u0001', '\ud800', '&#13;']) {
    for (const html of [`<a href="/x/[gal${gap}lery]">t</a>`, `t<img src="/x/[gal${gap}lery]">`]) assert.equal(clean(html), 't', JSON.stringify(html))
  }
  assert.equal(clean('<a href="/x/[gallery x]">t</a>'), 't')
  assert.deepEqual(findShortcodes('<a href="/x/[gal&#10;lery]">t</a>'), { removed: ['gallery'], unknown: [] })
})

test('brackets are not matched across a block boundary: the text stays', () => {
  const kept = '<p>[video below</p><p>Keep me</p><p>end]</p>'
  assert.equal(clean(kept), kept)
  assert.deepEqual(findShortcodes(kept), { removed: [], unknown: [] })
  for (const html of ['<ul><li>[video</li><li>x]</li></ul>', '<p>[video</p>x]', '[video<hr>x]', '<table><tr><td>[video</td><td>x]</td></tr></table>', '<p>[gallery a="</p><p>"]</p>']) {
    assert.ok(seen(clean(html)).startsWith('['), html)
    assert.equal(clean(clean(html)), clean(html), html)
  }
  // A dropped block leaves only a line break, so it is made a blank line where a bracket is open: the stored text reads the same a second time.
  for (const html of ['<div>[video below</div><div>Keep me</div><div>end]</div>', '<div>[video</div>x]', '[video<div>x]']) {
    assert.match(seen(clean(html)), /\[video.*\]$/, html)
    assert.equal(clean(clean(html)), clean(html), html)
  }
  assert.equal(clean('a[video\n\nx]b'), 'a[video\n\nx]b', 'a blank line ends a block of plain text')
  assert.equal(clean('a[video\nx]b'), 'ab')
  // Markup inside a quoted value is part of the value: the shortcode opens and closes in the same block.
  assert.equal(clean('<div>a[gallery title="<p>x</p><hr>"]b</div>'), '\na<p></p><hr>b\n')
})

test('sup, sub and del end with the block they were opened in', () => {
  assert.equal(clean('<p>10 m<sup>2</p><p>rest</p>'), '<p>10 m<sup>2</sup></p><p>rest</p>')
  assert.equal(clean('<p><del>\u00a35</p><p>\u00a34</p>'), '<p><del>\u00a35</del></p><p>\u00a34</p>')
  assert.equal(clean('<ul><li>H<sub>2<li>O</ul>'), '<ul><li>H<sub>2</sub></li><li>O</li></ul>')
  assert.equal(clean('<table><tr><td><sup>a</td><td>b</td></tr></table>c'), '<table><tbody><tr><td><sup>a</sup></td><td>b</td></tr></tbody></table>c')
  assert.equal(clean('<p>a<sup>b<p>c'), '<p>a<sup>b</sup></p><p>c</p>')
  assert.equal(clean('<div><sup>a</div>b'), '\n<sup>a</sup>\nb')
  assert.equal(clean('<sup><p>a</p><p>b</p></sup>c'), '<p><sup>a</sup></p><p><sup>b</sup></p>c')
  assert.equal(clean('<del>x<p>a</p>b'), '<del>x</del><p><del>a</del></p><del>b</del>')
  assert.equal(clean('<p><strong>a</p><p>b</p>'), '<p><strong>a</strong></p><p><strong>b</strong></p>', 'the others are still carried on')
})

test('a shortcode is removed when an attribute holds markup, when it is split by tags, nested or written as references', () => {
  assert.equal(clean('a[caption title="<strong>x</strong>"]y[/caption]b'), 'ayb')
  assert.equal(clean('a[gallery title="<p>x</p>" ids="1"/]b'), 'a<p></p>b')
  assert.equal(clean('a[gallery title=&quot;<em>x</em>&quot;]b'), 'ab')
  assert.equal(clean('[gal<span></span>lery]'), '')
  assert.equal(clean('&#91;gallery&#93; x'), ' x')
  assert.equal(clean('[gallery [gallery]] x'), ' x', 'removing one does not leave another behind')
  assert.equal(clean('[gallery <em>[video]</em>]x'), 'x')
  assert.equal(clean('<a href="/a">[gallery]</a>b'), 'b', 'a link with nothing left in it goes')
  assert.equal(clean('[gallery ids="1"'), '[gallery ids=&quot;1&quot;')
  assert.deepEqual(findShortcodes('<script>[gallery]</script><!-- [video] -->'), { removed: [], unknown: [] }, 'only text that would be shown')
})

test('a shortcode in alt is removed; a link or picture whose address holds one is refused', () => {
  assert.equal(clean('<img src="https://e.com/a.png" alt="A [gallery ids=1] nozzle [stepper_z]">'), '<img src="https://e.com/a.png" alt="A  nozzle [stepper_z]">')
  assert.equal(clean('<a href="https://e.com/?x=[add_to_cart_url id=1]">buy</a>'), 'buy')
  assert.equal(clean('<a href="[product_page]">buy</a>'), 'buy')
  assert.equal(clean('<img src="https://e.com/[video].png">'), '')
  assert.deepEqual(findShortcodes('<img src="https://e.com/a.png" alt="[gallery]"><a href="/x/[video]">v</a>'), { removed: ['gallery', 'video'], unknown: [] })
})

test('further names are removed too, and unknown brackets that look like shortcodes are reported and stay', () => {
  const html = '[su_box title="<strong>x</strong>"]y[/su_box] [Best_Gallery id="1"] [tabs]a[/tabs] [stepper_z] [tmc2209 stepper_x]'
  assert.equal(clean('[tabs]a[/tabs]'), '[tabs]a[/tabs]')
  assert.deepEqual(findShortcodes(html), { removed: [], unknown: ['Best_Gallery', 'su_box', 'tabs'] })
  assert.equal(clean(html, ['su_box', 'Best_Gallery', 'tabs']), 'y  a [stepper_z] [tmc2209 stepper_x]')
  assert.deepEqual(findShortcodes(html, ['su_box', 'Best_Gallery', 'tabs']), { removed: ['Best_Gallery', 'su_box', 'tabs'], unknown: [] })
  assert.equal(clean('[gswpts_table id=1]', ['gswpts_table']), '[gswpts_table id=1]', 'the allowlisted one stays')
})

test('b and i are written as strong and em, h1 as h2, h5 and h6 as h4', () => {
  assert.equal(clean('<h1>a</h1><h5>b</h5><h6>c</h6><p><b>d</b> <i class="x">e</i></p>'), '<h2>a</h2><h4>b</h4><h4>c</h4><p><strong>d</strong> <em>e</em></p>')
})

test('pre, code, blockquote, sup, sub, del and hr are kept, without attributes', () => {
  const kept = '<blockquote><p>a</p>b</blockquote><p><code>c</code> m<sup>2</sup> H<sub>2</sub>O <del>d</del></p><hr><pre><code>e</code></pre>'
  assert.equal(clean(kept), kept)
  assert.equal(clean('<blockquote cite="x" class="y">a</blockquote><hr class="z"/><pre data-x="1">b</pre><code onclick="x">c</code>'), '<blockquote>a</blockquote><hr><pre>b</pre><code>c</code>')
  assert.equal(clean('<p>a<hr>b</p><p>c<pre>d</pre>e</p>'), '<p>a</p><hr>b<p>c</p><pre>d</pre>e')
  assert.equal(clean('<ul><hr></ul>'), '<ul><li><hr></li></ul>')
})

test('white space and line breaks inside pre are kept exactly', () => {
  const block = '<pre>  a\n\n\tb  \n</pre>'
  assert.equal(clean(block), block)
  assert.equal(clean('<pre>\nfirst line break is not content</pre>'), '<pre>first line break is not content</pre>', 'as a browser reads it')
  assert.equal(clean('<pre>\n\nx</pre>'), '<pre>\n\nx</pre>')
  assert.equal(clean('<pre>&#10;x</pre>'), '<pre>x</pre>')
  assert.equal(clean('<pre><strong></strong>\nx</pre>'), '<pre>\n\nx</pre>')
  assert.equal(clean('<pre>a\r\nb\rc&#13;d</pre>'), '<pre>a\nb\nc\nd</pre>', 'carriage returns are line feeds, as in a browser')
})

test('colspan and rowspan of 1 to 100 are kept on th and td; outside that the attribute goes, not the cell', () => {
  const kept = '<table><tbody><tr><th colspan="2">a</th><td colspan="100" rowspan="1">b</td></tr></tbody></table>'
  assert.equal(clean(kept), kept)
  for (const bad of ['0', '101', '-1', '2.5', 'x', '', '1000000']) {
    assert.equal(clean(`<table><td colspan="${bad}" rowspan="${bad}" width="1">a</td></table>`), '<table><tbody><tr><td>a</td></tr></tbody></table>', bad)
  }
  assert.equal(clean('<table><td rowspan=" 007">a</table>'), '<table><tbody><tr><td>a</td></tr></tbody></table>')
  assert.equal(clean('<table><td rowspan="007">a</table>'), '<table><tbody><tr><td rowspan="7">a</td></tr></tbody></table>')
  assert.equal(clean('<p colspan="2">a</p>'), '<p>a</p>')
})

test('a figure loses its tags; a figcaption is a paragraph; a table caption is a paragraph before the table', () => {
  assert.equal(clean('<figure class="x"><img src="/a.png"><figcaption>Label</figcaption></figure>'), '\n<img src="/a.png"><p>Label</p>\n')
  assert.equal(clean('<table><caption>Sizes</caption><tr><td>a</td></tr></table>'), '<p>Sizes</p><table><tbody><tr><td>a</td></tr></tbody></table>')
  assert.equal(clean('<table>\n<caption><b>S</b></caption>\n<td>a</table>'), '\n<p><strong>S</strong></p><table>\n<tbody><tr><td>a</td></tr></tbody></table>')
  assert.equal(clean('<table><caption>unclosed<tr><td>a</table>b'), '<p>unclosed</p><table><tbody><tr><td>a</td></tr></tbody></table>b')
  assert.equal(clean('<table><caption>only</table>b'), '<p>only</p><table></table>b')
  assert.equal(clean('<table><tr><td>a</td></tr><caption>late</caption></table>'), '<table><tbody><tr><td>a</td></tr>\n<tr><td>late\n</td></tr></tbody></table>')
  assert.equal(clean('<caption>no table</caption>'), '\nno table\n')
})

test('an inline element around a block is carried into it, and none is written without content', () => {
  assert.equal(clean('<strong><p>a</p></strong>'), '<p><strong>a</strong></p>')
  assert.equal(clean('<a href="/x"><h3>Title</h3></a>after'), '<h3><a href="/x">Title</a></h3>after')
  assert.equal(clean('<b><ul><li>a</li><li>b</li></ul>c</b>'), '<ul><li><strong>a</strong></li><li><strong>b</strong></li></ul><strong>c</strong>')
  assert.equal(clean('<strong><em><p>a</p></em>b</strong>'), '<p><strong><em>a</em></strong></p><strong>b</strong>')
  assert.equal(clean('<a href="/x"><img src="/a.png"></a>'), '<a href="/x"><img src="/a.png"></a>', 'a picture is content')
  for (const name of ['a href="/x"', 'strong', 'em', 'code', 'sup', 'sub', 'del', 'i class="icon"']) {
    const tag = name.split(' ')[0]
    assert.equal(clean(`x<${name}></${tag}>y<${name}> </${tag}>z<${name}><br></${tag}>`), 'xy z<br>', name)
  }
  assert.equal(clean('<strong>a<strong>b</strong>c</strong>d'), '<strong>abc</strong>d')
  assert.equal(clean('<table><tr><td><strong>a</td><td>b</td></tr></table>'), '<table><tbody><tr><td><strong>a</strong></td><td>b</td></tr></tbody></table>', 'nothing is carried out of a cell')
  // What is carried is bounded: a long link over very many paragraphs does not multiply.
  const long = `<a href="/${'x'.repeat(2000)}">${'<p>y</p>'.repeat(20000)}`
  assert.ok(clean(long).length < long.length * 3)
})

test('a self-closed raw text element inside a drawing does not swallow the rest', () => {
  for (const name of ['title', 'style', 'script', 'textarea']) {
    assert.equal(clean(`a<svg><${name}/></svg>b<p>rest</p>`), 'ab<p>rest</p>', name)
    assert.equal(clean(`a<math><${name} /></math>b`), 'ab', name)
    assert.equal(clean(`a<${name}/>gone</${name}>b`), 'ab', `${name} outside a drawing is not closed by its slash`)
  }
})

test('every HTML 4 entity is read; in text the old ones also without a semicolon', () => {
  assert.equal(clean('&Phi;&sigma;&lambda;&hearts;&Sigma;&sigmaf;&frasl;&sum;&rArr;&zwj;&lang;'), 'Φσλ♥Σς⁄∑⇒\u200d⟨')
  assert.equal(clean('AT&amp T &nbsp x &copy2027 &AMP; &lt b'), 'AT&amp; T \u00a0 x ©2027 &amp; &lt; b')
  assert.equal(clean('&hearts x &euro'), '&amp;hearts x &amp;euro', 'the newer ones need their semicolon')
  assert.equal(clean('<a href="/?a=1&copy=2&sect=3">x</a><img src="/a.png" alt="&nbsp x">'), '<a href="/?a=1&amp;copy=2&amp;sect=3">x</a><img src="/a.png" alt="&amp;nbsp x">', 'not in attributes')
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

/**
 * The output of `clean`, which must take no more than `bound` ms of this process's processor time, the best of up to three tries: the time on the clock depends on what else the machine does. The
 * bounds are many times what the linear sanitiser needs and well under what a walk back over the input costs at these sizes.
 */
const within = (bound: number, input: string, what: string): string => {
  let best = Infinity
  let out = ''
  for (let attempt = 0; attempt < 3 && best >= bound; attempt++) {
    const started = process.cpuUsage()
    out = clean(input)
    const used = process.cpuUsage(started)
    best = Math.min(best, (used.user + used.system) / 1000)
  }
  assert.ok(best < bound, `${what}: ${best.toFixed(0)} ms of processor time`)
  return out
}

test('a million characters of what once was walked back over, or could be, stays quick', () => {
  const size = 1_000_000
  const shapes: [string, string][] = [
    ['', '<caption>'], ['<p>', '<caption>'], ['', '<div><caption>'], ['<table><td>', '<caption>'], ['<table><tbody></tbody>', '<caption>'], ['<table><tr></tr>', '<div>'], ['<p>', '<div>'], ['', '</section>'], ['<table>', '<div><caption></caption>'],
    ['', '[gallery a="'], ['', `[gallery a="[gallery b='`], ['[', '[video]'], ['[video a="', '[x]'], ['<p>[', '<div>x</div>'], ['[', '<p>]</p>'],
  ]
  for (const [start, unit] of shapes) {
    const input = start + unit.repeat(Math.ceil(size / unit.length))
    within(8000, input, `${JSON.stringify(start)} + ${JSON.stringify(unit)}`)
  }
})

test('very long input takes no quadratic time', () => {
  const size = 200_000
  for (const unit of ['<', '>', '&', '[', ']', '[a]', '[[', '[gallery ', '[gallery <p>', '[gallery title="', '[tabs]', '[/tabs]', '<strong><p>x</p>', '<em><ul><li>x', '<pre>\n', '<table><caption>x', '<table><caption>', '<b></b>', '<a', '<a ', '<a x=', '<a x="', '</', '</a', '<!', '<!--', '<![CDATA[', '<?', '<p>', '</p>', '<strong>', '<ul><li>', '</em>', '<svg>', '</svg>', '<script>', '&#', '&amp', '[gallery]', '<table><td>', '<div>', 'a<br>']) {
    const input = unit.repeat(Math.ceil(size / unit.length))
    const out = within(2000, input, JSON.stringify(unit))
    assert.ok(out.length < input.length * 8 + 1000, `${JSON.stringify(unit)}: output ${out.length}`)
  }
  const mixed = `${'<strong>'.repeat(size / 16)}${'</em></tr></li>'.repeat(size / 16)}`
  within(2000, mixed, 'many end tags against a deep stack')
})

/**
 * AN INDEPENDENT READER OF THE OUTPUT. It shares no code with the sanitiser: the output must be exactly this small grammar, balanced, with each element only where HTML allows it.
 */
const INLINE = ['strong', 'em', 'a', 'code', 'sup', 'sub', 'del']
const PHRASING = ['', ...INLINE, 'br', 'img']
const FLOW = [...PHRASING, 'p', 'h2', 'h3', 'h4', 'ul', 'ol', 'table', 'blockquote', 'pre', 'hr']
const VOID = ['br', 'img', 'hr']
const CHILDREN: Record<string, string[]> = {
  root: FLOW, li: FLOW, td: FLOW, th: FLOW, blockquote: FLOW,
  p: PHRASING, h2: PHRASING, h3: PHRASING, h4: PHRASING, pre: PHRASING, ...Object.fromEntries(INLINE.map((name) => [name, PHRASING])),
  ul: ['li'], ol: ['li'], table: ['thead', 'tbody'], thead: ['tr'], tbody: ['tr'], tr: ['th', 'td'],
}
const TAG = /^<(\/?)([a-z0-9]+)((?: [a-z]+="[^"<>]*")*)>/
const TEXT_ENTITY = /^&(?:amp|lt|gt|quot|#39);/

function assertOnlyAllowed(html: string): void {
  const stack: string[] = ['root']
  /** For each open element: has it had text or a picture. */
  const filled: boolean[] = [false]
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
        const had = filled.pop()!
        if (INLINE.includes(name)) assert.ok(had, `an empty <${name}>: ${html.slice(Math.max(0, i - 60), i + 10)}`)
        if (had) filled[filled.length - 1] = true
      } else {
        assert.ok(CHILDREN[top].includes(name), `<${name}> inside ${top}: ${html.slice(Math.max(0, i - 80), i + 40)}`)
        assert.ok(VOID.includes(name) || name in CHILDREN, `<${name}> is not allowed`)
        if (INLINE.includes(name)) assert.ok(!stack.includes(name), `${name} inside ${name}`)
        const pairs = [...attributes.matchAll(/ ([a-z]+)="([^"]*)"/g)].map((m) => [m[1], m[2]] as const)
        assert.equal(new Set(pairs.map(([key]) => key)).size, pairs.length, 'no attribute twice')
        for (const [key, value] of pairs) {
          if (name === 'a' && key === 'href') assert.match(value, /^(?:https?:\/\/[^/\\?#\s]|mailto:\S|tel:\S|\/(?![/\\]))[^\s\\]*$/, `href ${value}`)
          else if (name === 'a' && key === 'rel') assert.equal(value, 'noopener')
          else if (name === 'img' && key === 'src') assert.match(value, /^(?:https:\/\/[^/\\?#\s]|\/(?![/\\]))[^\s\\]*$/, `src ${value}`)
          else if (name === 'img' && key === 'alt') { /* any escaped text */ } else if (name === 'img' && (key === 'width' || key === 'height')) assert.match(value, /^[0-9]{1,5}$/)
          else if ((name === 'td' || name === 'th') && (key === 'colspan' || key === 'rowspan')) assert.match(value, /^(?:[1-9][0-9]?|100)$/)
          else assert.fail(`attribute ${key} on <${name}>`)
        }
        if (name === 'img') filled[filled.length - 1] = true
        if (!VOID.includes(name)) {
          stack.push(name)
          filled.push(false)
        }
      }
      i += whole.length
      continue
    }
    assert.ok(char !== '>' && char !== '"' && char !== "'", `unescaped ${char} at ${i}`)
    assert.ok(char !== '&' || TEXT_ENTITY.test(html.slice(i, i + 8)), `unescaped & at ${i}`)
    assert.notEqual(char, '\r')
    if (!/[\t\n\f ]/.test(char)) {
      assert.ok(CHILDREN[top].includes(''), `text inside ${top}: ${html.slice(Math.max(0, i - 80), i + 40)}`)
      filled[filled.length - 1] = true
    }
    i++
  }
  assert.deepEqual(stack, ['root'], 'everything is closed')
}

const FRAGMENTS = [
  '<', '>', '/', '=', '"', "'", '&', ';', '#', 'x', ' ', '\n', '\t', '\u0000', '!', '-', '[', ']', '_', 'a', 'é', '😀', '\ud800',
  '<p', '<p>', '</p>', '<ul>', '</ul>', '<ol>', '<li>', '</li>', '<table>', '</table>', '<thead>', '<tbody>', '<tr>', '</tr>', '<td>', '</td>', '<th>', '<h2>', '</h2>', '<h3>', '<h4>',
  '<strong>', '</strong>', '<em>', '</em>', '<a', ' href=', 'javascript:', 'https://', '//', 'mailto:', '/x', '</a>', '<img', ' src=', ' alt=', ' width=', '7', '<br>',
  '<b>', '</b>', '<i>', '</i>', '<h1>', '<h5>', '</h5>', '<h6>', '<pre>', '<pre>\n', '</pre>', '\r', '<code>', '</code>', '<blockquote>', '</blockquote>', '<sup>', '</sup>', '<sub>', '</sub>', '<del>', '</del>', '<hr>',
  ' colspan=', ' rowspan=', '2', '101', '<caption>', '</caption>', '<figure>', '<figcaption>', '</figcaption>', '<th', '[video]', '[video ', '[/video]', '[gallery]', '[stepper_z]', '"<', '>"',
  '<div>', '</div>', '<span>', '<script>', '</script>', '<style>', '<svg>', '</svg>', '<math>', '<textarea>', '<template>', '</template>', '<iframe', '<plaintext>',
  '<constructor', '<!--', '-->', '<![CDATA[', ']]>', '&lt;', '&amp;', '&#106;', '&#x3c;', '&quot', 'onclick=', 'style=', 'srcset=', 'target=', '[gallery', '[/caption]', '[gswpts_table', 'id=', 'gallery', '&#10;', '\u0001', '="', '"]', '\n\n',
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
    if (run % 2 === 0) input = `${['<a href=https://', '<a href="/', '<img src=https://', '<table><td>', '<ul>', '<p alt=x', '<pre>', '<blockquote><sup>', '<table><tr><th colspan=2>', '<del><code><sub>', '<hr>', '<table><th rowspan=7>'][random(12)]}${input}`
    const once = clean(input)
    for (const [, name] of once.matchAll(/(?:<| (?=(?:col|row)span="))([a-z0-9]+)/g)) reached.set(name, (reached.get(name) ?? 0) + 1)
    try {
      assertOnlyAllowed(once)
      assert.equal(clean(once), once, 'not idempotent')
    } catch (error) {
      throw new Error(`run ${run}, input ${JSON.stringify(input)}, output ${JSON.stringify(once)}: ${(error as Error).message}`)
    }
  }
  for (const name of ['p', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'strong', 'em', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'br', 'img', 'pre', 'code', 'blockquote', 'sup', 'sub', 'del', 'hr', 'colspan', 'rowspan']) assert.ok((reached.get(name) ?? 0) >= 50, `<${name}> was written ${reached.get(name) ?? 0} times`)
})

test('addresses with control characters, line breaks, lone surrogates and shortcodes: sanitising twice gives the same', () => {
  const pieces = ['/', 'x', '[', ']', 'gallery', 'gal', 'lery', ' ', '=', '&#10;', '&#13;', '\n', '\r', '\t', '\u0001', '\u0085', '\ud800', '\udc00', '\u200b', '%', '//e.com', 'https://e.com/', '&quot;', "'", '&#91;', '&#93;', 'video', '.', '-']
  let seed = 0xadd5
  const random = (below: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % below
  }
  for (let run = 0; run < 20000; run++) {
    let address = random(2) === 0 ? '/' : 'https://e.com/'
    for (let part = random(14); part >= 0; part--) address += pieces[random(pieces.length)]
    const input = random(2) === 0 ? `<a href="${address}">t</a>` : `<img src="${address}" alt="${address}">`
    const once = clean(input)
    assert.equal(clean(once), once, `run ${run}: ${JSON.stringify(input)}`)
    assert.deepEqual(findShortcodes(once).removed, [], `run ${run}: ${JSON.stringify(input)}`)
  }
})

/** The text a reader sees, without white space. */
const seen = (html: string): string => html.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s/g, '')

test('generated documents: all visible text survives, in order, except inside dropped elements and removed shortcodes', () => {
  const tags = ['p', 'h1', 'h2', 'h3', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'b', 'em', 'i', 'a href="/x"', 'a', 'table', 'thead', 'tbody', 'tr', 'td colspan="2"', 'th', 'pre', 'code', 'blockquote', 'sup', 'sub', 'del', 'div', 'span', 'u', 'section', 'figure', 'figcaption', 'font', 'form', 'button']
  let seed = 0x7ea1
  const random = (below: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % below
  }
  let words = 0
  for (let run = 0; run < 3000; run++) {
    let input = ''
    let expected = ''
    for (let part = random(50); part >= 0; part--) {
      const tag = tags[random(tags.length)]
      const word = `w${words++}.`
      const kind = random(14)
      if (kind < 3) input += `<${tag}>`
      else if (kind < 5) input += `</${tag.split(' ')[0]}>`
      else if (kind < 9) {
        input += word
        expected += word
      } else if (kind === 9) input += ['\n', ' ', '<br>', '<hr>', '<img src="/a.png">', '<input value="x">'][random(6)]
      else if (kind === 10) input += [`<script>${word}</script>`, `<style>${word}</style>`, `<svg><g>${word}</g></svg>`, `<select><option>${word}</option></select>`, `<!--[if ${word}]-->`][random(5)]
      else if (kind === 11) input += `[gallery ids="${word}"]`
      else if (kind === 12) {
        input += `[stepper_${word}]`
        expected += `[stepper_${word}]`
      } else {
        input += `[video]${word}[/video]`
        expected += word
      }
    }
    // A caption before the first row is moved in front of its table, so it is not generated here: it has its own test.
    const out = clean(input)
    assert.equal(seen(out), expected, `run ${run}: ${JSON.stringify(input)} -> ${JSON.stringify(out)}`)
    assert.equal(clean(out), out, `run ${run}: ${JSON.stringify(input)}`)
    assertOnlyAllowed(out)
  }
})
