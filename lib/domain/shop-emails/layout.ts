/**
 * HOW A CUSTOMER EMAIL LOOKS. A template hands over plain strings; this file alone writes HTML and escapes every one of them, so no template and
 * no value (a name, a product, a tracking number) can put markup in a mail. No remote image and no tracking pixel: the one image there can be
 * is the shop's logo, which travels inside the mail (`cid:`). A link is written as given (never rewritten) and only to a host the caller allows. Pure.
 */
export type EmailBlock =
  | { type: 'text'; text: string }
  | { type: 'heading'; text: string }
  | { type: 'list'; items: string[] }
  /** Label and value pairs, such as totals; `strong` marks the total. */
  | { type: 'rows'; rows: { label: string; value: string; strong?: boolean }[] }
  /** Lines that belong together, such as a postal address. */
  | { type: 'lines'; lines: string[] }
  | { type: 'button'; label: string; url: string }

/** The shop's logo: an image the caller attaches to the mail under this Content-ID. Nothing is fetched when the mail is read. */
export type EmailLogo = { cid: string; width: number; height: number }

export type EmailLayoutInput = {
  language: string
  subject: string
  greeting: string
  blocks: EmailBlock[]
  /** The closing, line by line ("Thanks,", the shop name). */
  signOff: string[]
  shopName: string
  /** The shop's legal footer, line by line, as the caller passes it. */
  legalFooter: string[]
  allowedLinkHosts: readonly string[]
  primaryColor?: string
  logo?: EmailLogo
}

const DEFAULT_COLOR = '#1a1a2e'

export function escapeEmailHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** One line of text: a value can never start a line of its own (in a subject that would be a header). */
export function oneLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ').trim()
}

export function assertAllowedLink(url: string, allowedHosts: readonly string[]): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`Email link is not a URL: ${JSON.stringify(url)}`)
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error(`Email link must be a plain https link: ${JSON.stringify(url)}`)
  if (!allowedHosts.some((host) => host.toLowerCase() === parsed.host)) throw new Error(`Email link host "${parsed.host}" is not allowed`)
  // The parsed form: nothing a mail client could read differently from the host that was checked.
  return parsed.href
}

/** The logo on white, above the coloured header: a logo drawn for paper would be lost on the colour. */
function logoRow(logo: EmailLogo, alt: string): string {
  if (!/^[A-Za-z0-9._-]+(@[A-Za-z0-9.-]+)?$/.test(logo.cid)) throw new Error(`Not a Content-ID: ${JSON.stringify(logo.cid)}`)
  const size = (value: number) => String(Math.max(1, Math.round(value)))
  return `<tr><td style="background:#ffffff;padding:18px 28px;"><img src="cid:${logo.cid}" width="${size(logo.width)}" height="${size(logo.height)}" alt="${alt}" style="display:block;border:0;"></td></tr>\n`
}

const P = 'margin:0 0 14px;color:#333333;font-size:15px;line-height:1.5;'

function blockHtml(block: EmailBlock, color: string, hosts: readonly string[]): string {
  const safe = (value: string) => escapeEmailHtml(oneLine(value))
  switch (block.type) {
    case 'text':
      return `<p style="${P}">${safe(block.text)}</p>`
    case 'heading':
      return `<h2 style="margin:22px 0 8px;color:#111111;font-size:15px;">${safe(block.text)}</h2>`
    case 'list':
      return `<ul style="margin:0 0 14px;padding-left:20px;color:#333333;font-size:15px;line-height:1.6;">${block.items.map((item) => `<li>${safe(item)}</li>`).join('')}</ul>` // wms-connector-boundary-ok: 2027-01-01: email markup around escaped values, names no connector
    case 'rows':
      // wms-connector-boundary-ok: 2027-01-01: email markup around escaped values, names no connector
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;">${block.rows.map((row) => {
        const style = `padding:4px 0;font-size:15px;color:#333333;${row.strong ? 'font-weight:700;border-top:1px solid #dddddd;' : ''}`
        return `<tr><td style="${style}">${safe(row.label)}</td><td align="right" style="${style}padding-left:12px;white-space:nowrap;">${safe(row.value)}</td></tr>`
      }).join('')}</table>`
    case 'lines':
      return `<p style="${P}">${block.lines.map(safe).join('<br>')}</p>`
    case 'button':
      return `<p style="margin:22px 0;"><a href="${escapeEmailHtml(assertAllowedLink(block.url, hosts))}" style="display:inline-block;background:${color};color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:11px 24px;border-radius:6px;">${safe(block.label)}</a></p>`
  }
}

function blockText(block: EmailBlock, hosts: readonly string[], colon: string): string {
  switch (block.type) {
    case 'text':
      return oneLine(block.text)
    case 'heading':
      return oneLine(block.text).toUpperCase()
    case 'list':
      return block.items.map((item) => `- ${oneLine(item)}`).join('\n')
    case 'rows':
      return block.rows.map((row) => `${oneLine(row.label)}${colon} ${oneLine(row.value)}`).join('\n')
    case 'lines':
      return block.lines.map(oneLine).join('\n')
    case 'button':
      return `${oneLine(block.label)}${colon}\n${assertAllowedLink(block.url, hosts)}`
  }
}

export function layoutEmail(input: EmailLayoutInput): { html: string; text: string } {
  const color = /^#[0-9a-fA-F]{6}$/.test(input.primaryColor ?? '') ? (input.primaryColor as string) : DEFAULT_COLOR
  const hosts = input.allowedLinkHosts
  const safe = (value: string) => escapeEmailHtml(oneLine(value))

  const html = `<!DOCTYPE html>
<html lang="${safe(input.language)}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe(input.subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:8px;overflow:hidden;">
${input.logo ? logoRow(input.logo, safe(input.shopName)) : ''}<tr><td style="background:${color};padding:22px 28px;">
<p style="margin:0 0 4px;color:#ffffff;font-size:14px;">${safe(input.shopName)}</p>
<h1 style="margin:0;color:#ffffff;font-size:20px;line-height:1.3;">${safe(input.subject)}</h1>
</td></tr>
<tr><td style="padding:28px;word-break:break-word;">
<p style="${P}">${safe(input.greeting)}</p>
${input.blocks.map((block) => blockHtml(block, color, hosts)).join('\n')}
<p style="margin:24px 0 0;color:#333333;font-size:15px;line-height:1.5;">${input.signOff.map(safe).join('<br>')}</p>
</td></tr>
<tr><td style="background:#f8f9fa;padding:18px 28px;border-top:1px solid #eeeeee;">
<p style="margin:0;color:#6b6b6b;font-size:12px;line-height:1.5;text-align:center;">${input.legalFooter.map(safe).join('<br>')}</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`

  // French sets a space before a colon.
  const colon = input.language === 'fr' ? '\u00a0:' : ':'
  const text = `${[
    oneLine(input.greeting),
    ...input.blocks.map((block) => blockText(block, hosts, colon)),
    input.signOff.map(oneLine).join('\n'),
    `--\n${input.legalFooter.map(oneLine).join('\n')}`,
  ].join('\n\n')}\n`

  return { html, text }
}
