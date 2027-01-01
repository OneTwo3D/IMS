/**
 * A CUSTOMER EMAIL: kind, language and data in, subject, HTML and plain text out. Pure: no database, no settings, no clock. The shop's name, legal
 * footer and allowed link hosts are data the caller passes. Nothing here sends anything.
 */
import { layoutEmail, oneLine, type EmailLogo } from './layout'
import { resolveShopLanguage, translator } from './locale'
import { EMAIL_TEMPLATES, type EmailData, type EmailKind } from './templates'
import type { EmailTemplate, OrderEmailData } from './templates/types'

export type EmailShop = {
  name: string
  /** Legal footer, line by line (registered name, address, numbers). */
  legalFooter: string[]
  /** Hosts a button may point to (the shop, the carriers' tracking pages). A link to any other host throws. */
  allowedLinkHosts: readonly string[]
  /** "#rrggbb"; the header and button colour. */
  primaryColor?: string
  /** Only with the image itself attached to the mail under this Content-ID. */
  logo?: EmailLogo
}

export type RenderedEmail = { subject: string; html: string; text: string }

export function renderShopEmail<Kind extends EmailKind>(kind: Kind, language: string | null | undefined, data: EmailData<Kind>, shop: EmailShop): RenderedEmail {
  if (!Object.hasOwn(EMAIL_TEMPLATES, kind)) throw new Error(`Unknown email kind: ${String(kind)}`)
  const lang = resolveShopLanguage(language)
  const t = translator(lang)
  const template = EMAIL_TEMPLATES[kind] as unknown as EmailTemplate<OrderEmailData>
  const content = template(data, { language: lang, t })
  const name = data.customerName?.trim()
  const subject = oneLine(content.subject)
  const { html, text } = layoutEmail({
    language: lang,
    subject,
    greeting: name ? t('common.greetingNamed', { name }) : t('common.greeting'),
    blocks: [...content.blocks, { type: 'text', text: t('common.questions') }],
    signOff: [t('common.signOff'), shop.name],
    shopName: shop.name,
    legalFooter: shop.legalFooter,
    allowedLinkHosts: shop.allowedLinkHosts,
    primaryColor: shop.primaryColor,
    logo: shop.logo,
  })
  return { subject, html, text }
}
