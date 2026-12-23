'use server'

import { withFxTableWriteLock } from '@/lib/currencies/fx-table-lock'
import { getFxRateSourceInTx } from '@/lib/currencies/fx-source'
import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { requireInternalUser, requirePermission } from '@/lib/auth/server'
import { freshAuthRefusal } from '@/lib/auth/session-gates'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { getSettingValue, getSettingValues, serializeSettingValue } from '@/lib/settings-store'
import { isKnownCurrency } from '@/lib/reconciliation-pack/constants'
import { DEFAULT_BASE_CURRENCY, getFallbackCurrencyMeta, isBaseCurrencyLocked } from '@/lib/base-currency'
import { toIsoCountryCode } from '@/lib/countries'
import { DEFAULT_QUOTE_TEMPLATE } from '@/lib/domain/sales/sales-quote'
import { DEFAULT_TIMEZONE, isValidTimeZone } from '@/lib/format-datetime'
import { sendEmailWithSmtpSettings } from '@/lib/mailer'
import {
  assertIntegrationConnectionTestPassed,
  buildIntegrationConnectionFingerprint,
  integrationConnectionFingerprintSecret,
  recordIntegrationConnectionTest,
} from '@/lib/integration-connection-test-gate'

// ---------------------------------------------------------------------------
// Organisation
// ---------------------------------------------------------------------------

export type OrganisationData = {
  name: string
  legalName: string | null
  vatNumber: string | null
  companyNumber: string | null
  addressLine1: string | null
  addressLine2: string | null
  city: string | null
  county: string | null
  postcode: string | null
  country: string
  phone: string | null
  email: string | null
  website: string | null
  logoUrl: string | null
  documentLogoUrl: string | null
  baseCurrency: string
  timezone: string
}

export async function getOrganisation(): Promise<OrganisationData> {
  await requireInternalUser()
  const org = await db.organisation.findFirst()
  return {
    name: org?.name ?? '',
    legalName: org?.legalName ?? null,
    vatNumber: org?.vatNumber ?? null,
    companyNumber: org?.companyNumber ?? null,
    addressLine1: org?.addressLine1 ?? null,
    addressLine2: org?.addressLine2 ?? null,
    city: org?.city ?? null,
    county: org?.county ?? null,
    postcode: org?.postcode ?? null,
    country: org?.country ?? 'GB',
    phone: org?.phone ?? null,
    email: org?.email ?? null,
    website: org?.website ?? null,
    logoUrl: org?.logoUrl ?? null,
    documentLogoUrl: org?.documentLogoUrl ?? null,
    baseCurrency: org?.baseCurrency ?? DEFAULT_BASE_CURRENCY,
    timezone: org?.timezone ?? DEFAULT_TIMEZONE,
  }
}

export async function getBaseCurrencySettings(): Promise<{ locked: boolean }> {
  await requireInternalUser()
  return { locked: await isBaseCurrencyLocked() }
}

async function ensureOrganisationExists(): Promise<void> {
  const existing = await db.organisation.findFirst({ select: { id: true } })
  if (existing) return

  await db.organisation.create({
    data: {
      name: 'onetwoInventory',
      country: 'GB',
      baseCurrency: DEFAULT_BASE_CURRENCY,
    },
  })
}

export async function updateOrganisation(data: Partial<OrganisationData>): Promise<{ success: boolean; error?: string }> {
  await requirePermission('settings.company')
  try {
    const updateData = { ...data }
    if (updateData.country !== undefined && updateData.country !== null) {
      const normalizedCountry = toIsoCountryCode(updateData.country)
      if (!normalizedCountry) {
        return { success: false, error: 'Select a valid country.' }
      }
      updateData.country = normalizedCountry
    }
    if (updateData.timezone !== undefined && updateData.timezone !== null) {
      const tz = updateData.timezone.trim()
      if (!isValidTimeZone(tz)) {
        return { success: false, error: 'Select a valid timezone.' }
      }
      updateData.timezone = tz
    }

    // Only the code is normalised here. Whether the base may change (the current base, the lock marker, the FX source) is decided ONCE, inside the FX table lock below: a check made before the lock
    // reads state a request queued for the lock can find out of date by the time it gets the lock.
    // EVERY supplied value (even '' or spaces) is normalised and then checked, and takes the locked path below: only a request that supplies no base at all may skip the lock.
    if (updateData.baseCurrency !== undefined) {
      const normalizedBase = typeof updateData.baseCurrency === 'string' ? updateData.baseCurrency.toUpperCase().trim() : ''
      if (!isKnownCurrency(normalizedBase)) return { success: false, error: 'Select a valid base currency.' }
      updateData.baseCurrency = normalizedBase
    }

    await ensureOrganisationExists()
    // A change of the BASE currency is a write the rate table depends on: it, and the activation of the new base currency it implies, take the same exclusive lock as the rate writers and the FX source
    // switch (a CSV import holds the table still). While the FX source is Aelia a change of base is REFUSED outright: Aelia's rates are quoted against a fixed base, the new base would be activated and the
    // old base would become an active foreign currency, neither of them checked for Aelia coverage. Switch the source to ECB first.
    if (updateData.baseCurrency !== undefined) {
      const code = updateData.baseCurrency
      const refusal = await withFxTableWriteLock(async (tx) => {
        // EVERYTHING THAT DECIDES IS READ HERE, under the lock: a request that waited for it (behind a source switch or another base change) must not compare against the base or the lock marker it saw
        // before the wait.
        const currentBase = (await tx.organisation.findFirst({ select: { baseCurrency: true } }))?.baseCurrency ?? DEFAULT_BASE_CURRENCY
        if (code !== currentBase) {
          if ((await getFxRateSourceInTx(tx)) === 'aelia') {
            return `The base currency cannot be changed while the FX source is Aelia: Aelia's rates are quoted against ${currentBase}. Switch the FX source to ECB first.`
          }
          if (await isBaseCurrencyLocked(tx)) return 'Base currency is locked after setup. Reset the database to change it.'
        }
        const existing = await tx.currency.findUnique({ where: { code } })
        if (!existing) {
          const fallback = getFallbackCurrencyMeta(code)
          await tx.currency.create({
            data: { code, name: fallback.name, symbol: fallback.symbol, symbolPosition: fallback.symbolPosition, active: true },
          })
        } else if (!existing.active) {
          await tx.currency.update({ where: { code }, data: { active: true } })
        }
        await tx.organisation.updateMany({ data: updateData })
        // The marker is written in THIS transaction, so the base and the fact that it is locked commit together before the FX lock is released: a different-base request queued behind this one gets the lock
        // and finds the marker, instead of an empty install it may change again.
        await tx.setting.upsert({
          where: { key: 'base_currency_locked' },
          create: { key: 'base_currency_locked', value: 'true' },
          update: { value: 'true' },
        })
        return null
      })
      if (refusal) return { success: false, error: refusal }
    } else await db.organisation.updateMany({ data: updateData })
    await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'updated', description: 'Updated company details' })
    revalidatePath('/settings')
    revalidatePath('/settings/company')
    revalidatePath('/settings/accounting')
    return { success: true }
  } catch (e) {
    await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'updated', level: 'ERROR', description: `Failed to update company details: ${e}` })
    return { success: false, error: 'Failed to update company details.' }
  }
}

export async function updateLogoUrl(logoUrl: string | null): Promise<{ success: boolean }> {
  await requirePermission('settings.company')
  await ensureOrganisationExists()
  await db.organisation.updateMany({ data: { logoUrl } })
  await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'updated', description: logoUrl ? 'Updated company logo' : 'Removed company logo' })
  revalidatePath('/settings')
  revalidatePath('/settings/company')
  return { success: true }
}

// ---------------------------------------------------------------------------
// Numbering Formats
// ---------------------------------------------------------------------------
//
// Single source of truth for all document number prefixes used across the
// system. Consumers (sales orders, purchase orders, invoices, credit notes,
// and each shopping connector's order import) read these keys directly from
// the Setting table, so the same values apply everywhere.
//
// The structure splits into:
//   - Core prefixes: SO, PO, Invoice, Credit Note (always present)
//   - Connector prefixes: one { orderPrefix, invPrefix } pair per supported
//     shopping connector. Declared in lib/connectors/shopping-registry.ts.

import { SHOPPING_CONNECTORS, type ShoppingConnectorId } from '@/lib/connectors/shopping-registry'

type CoreNumberingKey = 'so_prefix' | 'po_prefix' | 'inv_prefix' | 'cn_prefix'

export type NumberingFormats = {
  so_prefix: string   // Manual IMS sales order references
  po_prefix: string   // Purchase order references
  inv_prefix: string  // Manual invoice numbers (accounting connector)
  cn_prefix: string   // Credit note numbers
  connectors: Record<string, { orderPrefix: string; invPrefix: string }>
}

const CORE_DEFAULTS: Record<CoreNumberingKey, string> = {
  so_prefix: 'SO-',
  po_prefix: 'PO-',
  inv_prefix: 'INV-',
  cn_prefix: 'CN-',
}

/** Legacy Setting keys we transparently read as fallbacks during migration. */
const CORE_LEGACY_KEYS: Record<CoreNumberingKey, string[]> = {
  so_prefix: ['numbering_so_prefix'],
  po_prefix: ['numbering_po_prefix'],
  inv_prefix: ['numbering_inv_prefix', 'manual_invoice_prefix'],
  cn_prefix: ['numbering_cn_prefix'],
}

export async function getNumberingFormats(
  options?: { internalBypassToken?: symbol },
): Promise<NumberingFormats> {
  // scjz.71: internal/cron callers (e.g. the payment-poller chargeback) have no user
  // session, so requireAuth would redirect (NEXT_REDIRECT). The numbering formats are
  // non-sensitive settings; bypass the session check for trusted internal callers.
  if (options?.internalBypassToken !== INTERNAL_ACTION_BYPASS) {
    await requireInternalUser()
  }

  const connectorKeys = SHOPPING_CONNECTORS.flatMap((c) => [
    c.orderKey, c.invKey,
    ...(c.legacyOrderKeys ?? []), ...(c.legacyInvKeys ?? []),
  ])
  const keys: string[] = [
    ...(Object.keys(CORE_DEFAULTS) as CoreNumberingKey[]),
    ...Object.values(CORE_LEGACY_KEYS).flat(),
    ...connectorKeys,
  ]
  const rows = await db.setting.findMany({ where: { key: { in: keys } } })
  const map = new Map(rows.map((r) => [r.key, r.value]))

  // Resolve core prefixes with legacy fallback
  const core: Record<CoreNumberingKey, string> = { ...CORE_DEFAULTS }
  for (const k of Object.keys(CORE_DEFAULTS) as CoreNumberingKey[]) {
    const direct = map.get(k)
    if (direct !== undefined) { core[k] = direct; continue }
    for (const legacy of CORE_LEGACY_KEYS[k]) {
      const v = map.get(legacy)
      if (v !== undefined) { core[k] = v; break }
    }
  }

  // Resolve connector prefixes with legacy fallback
  const connectors: Record<string, { orderPrefix: string; invPrefix: string }> = {}
  for (const c of SHOPPING_CONNECTORS) {
    const orderPrefix =
      map.get(c.orderKey)
      ?? c.legacyOrderKeys?.map((k) => map.get(k)).find((v) => v !== undefined)
      ?? c.defaultOrder
    const invPrefix =
      map.get(c.invKey)
      ?? c.legacyInvKeys?.map((k) => map.get(k)).find((v) => v !== undefined)
      ?? c.defaultInv
    connectors[c.id] = { orderPrefix, invPrefix }
  }

  return { ...core, connectors }
}

export async function saveNumberingFormats(data: NumberingFormats): Promise<{ success: boolean }> {
  await requirePermission('settings.company')

  const writes: Array<{ key: string; value: string }> = [
    { key: 'so_prefix', value: data.so_prefix },
    { key: 'po_prefix', value: data.po_prefix },
    { key: 'inv_prefix', value: data.inv_prefix },
    { key: 'cn_prefix', value: data.cn_prefix },
  ]

  for (const c of SHOPPING_CONNECTORS) {
    const cp = data.connectors[c.id]
    if (!cp) continue
    writes.push({ key: c.orderKey, value: cp.orderPrefix })
    writes.push({ key: c.invKey, value: cp.invPrefix })
  }

  const ops = writes.map((w) =>
    db.setting.upsert({ where: { key: w.key }, create: { key: w.key, value: w.value }, update: { value: w.value } }),
  )
  await db.$transaction(ops)
  await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'updated', description: 'Updated document numbering formats' })
  revalidatePath('/settings/company')
  revalidatePath('/sync')
  return { success: true }
}

// Re-export so client components can consume the registry via the server action module boundary
export async function getShoppingConnectors(): Promise<
  Array<{ id: ShoppingConnectorId; label: string; available: boolean }>
> {
  return SHOPPING_CONNECTORS.map((c) => ({ id: c.id, label: c.label, available: c.available }))
}

// ---------------------------------------------------------------------------
// Email / SMTP settings
// ---------------------------------------------------------------------------

export type EmailSettings = {
  smtp_host: string
  smtp_port: string
  smtp_user: string
  smtp_pass: string
  smtp_secure: string
  from_name: string
  from_email: string
  reply_to: string
  sales_email: string
  purchases_email: string
  support_email: string
}

const EMAIL_DEFAULTS: EmailSettings = {
  smtp_host: '',
  smtp_port: '587',
  smtp_user: '',
  smtp_pass: '',
  smtp_secure: 'tls',
  from_name: '',
  from_email: '',
  reply_to: '',
  sales_email: '',
  purchases_email: '',
  support_email: '',
}

export async function getEmailSettings(): Promise<EmailSettings> {
  // o3d-512h: 'settings.company', not requireAuth. This export reads the stored
  // SMTP configuration — host, port, username, the routing mailboxes, and the
  // leading characters of the DECRYPTED password (email_smtp_pass is in
  // SENSITIVE_SETTING_KEYS, so getSettingValues decrypts it before the mask is
  // applied here). Under requireAuth every authenticated role — MANAGER,
  // WAREHOUSE, FINANCE, READONLY, SUPPLIER — could POST this action directly and
  // read the lot; masking three-plus characters of a password is not access
  // control, and neither is the fact that no UI outside the admin pages calls it.
  //
  // Both legitimate callers are already ADMIN-only (settings/company gates on
  // 'settings.company'; onboarding gates on requireAdmin), so this costs no role
  // anything it could legitimately reach.
  await requirePermission('settings.company')
  const keys = Object.keys(EMAIL_DEFAULTS).map((k) => `email_${k}`)
  const map = await getSettingValues(keys)
  const result = { ...EMAIL_DEFAULTS }
  for (const k of Object.keys(result) as (keyof EmailSettings)[]) {
    const v = map.get(`email_${k}`)
    if (v) result[k] = v
  }
  if (result.smtp_pass) {
    result.smtp_pass = result.smtp_pass.slice(0, 3) + '***'
  }
  return result
}

function isSmtpConfigured(data: EmailSettings): boolean {
  return Boolean(data.smtp_host.trim() || data.smtp_user.trim() || data.smtp_pass.trim() || data.from_email.trim())
}

async function buildEmailConnectionFingerprint(data: EmailSettings): Promise<string> {
  const storedPassword = data.smtp_pass.endsWith('***')
    ? (await getSettingValue('email_smtp_pass')) ?? ''
    : data.smtp_pass
  return buildIntegrationConnectionFingerprint({
    host: data.smtp_host.trim(),
    port: data.smtp_port.trim(),
    user: data.smtp_user.trim(),
    pass: integrationConnectionFingerprintSecret(storedPassword),
    secure: data.smtp_secure.trim(),
    fromName: data.from_name.trim(),
    fromEmail: data.from_email.trim(),
    replyTo: data.reply_to.trim(),
  })
}

/**
 * SEC-M10: a masked SMTP password means "use the stored one". The stored password may only ever be
 * presented to the server it was saved for. Otherwise any holder of settings.company could point the
 * host at a machine they run, send a test (or save), and receive the real password in the SMTP AUTH
 * exchange. Changing the server, port, user or security therefore requires typing the password.
 */
async function storedPasswordTargetChanged(data: EmailSettings): Promise<boolean> {
  if (!data.smtp_pass.endsWith('***')) return false
  const map = await getSettingValues(['email_smtp_host', 'email_smtp_port', 'email_smtp_user', 'email_smtp_secure'])
  const same = (key: string, supplied: string, fallback: string) =>
    (map.get(key) ?? fallback).trim().toLowerCase() === supplied.trim().toLowerCase()
  return !(
    same('email_smtp_host', data.smtp_host, '')
    && same('email_smtp_port', data.smtp_port, EMAIL_DEFAULTS.smtp_port)
    && same('email_smtp_user', data.smtp_user, '')
    && same('email_smtp_secure', data.smtp_secure, EMAIL_DEFAULTS.smtp_secure)
  )
}

const SMTP_TARGET_CHANGED_ERROR = 'The SMTP server, port, user or security changed. Re-enter the SMTP password to use it with the new settings.'

export async function saveEmailSettings(data: EmailSettings): Promise<{ success: boolean; error?: string; code?: string; reason?: string }> {
  // Fresh sign-in: the mail server carries password-reset links.
  const stale = freshAuthRefusal(await requirePermission('settings.company'))
  if (stale) return stale
  if (await storedPasswordTargetChanged(data)) return { success: false, error: SMTP_TARGET_CHANGED_ERROR }
  if (isSmtpConfigured(data)) {
    const gate = await assertIntegrationConnectionTestPassed('smtp', await buildEmailConnectionFingerprint(data), 'SMTP')
    if (!gate.ok) return { success: false, error: gate.error }
  }
  const ops = Object.entries(data)
    .filter(([k, v]) => !(k === 'smtp_pass' && v.endsWith('***')))
    .map(([k, v]) =>
      db.setting.upsert({
        where: { key: `email_${k}` },
        create: { key: `email_${k}`, value: serializeSettingValue(`email_${k}`, v) },
        update: { value: serializeSettingValue(`email_${k}`, v) },
      }),
    )
  await db.$transaction(ops)
  await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'updated', description: 'Updated email/SMTP settings' })
  revalidatePath('/settings/company')
  return { success: true }
}

export async function sendTestEmailSettings(
  data: EmailSettings,
  recipientEmail: string,
): Promise<{ success: boolean; message?: string; error?: string }> {
  await requirePermission('settings.company')
  if (await storedPasswordTargetChanged(data)) return { success: false, error: SMTP_TARGET_CHANGED_ERROR }

  const storedPassword = data.smtp_pass.endsWith('***')
    ? (await getSettingValue('email_smtp_pass')) ?? ''
    : data.smtp_pass
  const fingerprint = await buildEmailConnectionFingerprint(data)

  const result = await sendEmailWithSmtpSettings(
    {
      host: data.smtp_host,
      port: data.smtp_port,
      user: data.smtp_user,
      pass: storedPassword,
      secure: data.smtp_secure,
      fromName: data.from_name,
      fromEmail: data.from_email,
      replyTo: data.reply_to,
    },
    {
      to: recipientEmail,
      subject: 'SMTP test email',
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #111827;">
          <h1 style="font-size: 18px; margin: 0 0 12px;">SMTP test successful</h1>
          <p style="margin: 0 0 12px;">
            This message confirms the SMTP settings entered in Company Settings can send mail from this IMS instance.
          </p>
          <p style="margin: 0;">
            Sent to <strong>${recipientEmail}</strong> at ${new Date().toISOString()}.
          </p>
        </div>
      `,
    },
  )

  if (!result.success) {
    await recordIntegrationConnectionTest('smtp', {
      success: false,
      fingerprint,
      message: result.error ?? 'Failed to send test email.',
    })
    await logActivity({
      entityType: 'SETTING',
      tag: 'settings',
      action: 'updated',
      level: 'ERROR',
      description: `SMTP test failed for ${recipientEmail}: ${result.error ?? 'Unknown error'}`,
    })
    return { success: false, error: result.error ?? 'Failed to send test email.' }
  }
  await recordIntegrationConnectionTest('smtp', {
    success: true,
    fingerprint,
    message: `Test email sent to ${recipientEmail}.`,
  })

  await logActivity({
    entityType: 'SETTING',
    tag: 'settings',
    action: 'updated',
    description: `Sent SMTP test email to ${recipientEmail}`,
  })

  return {
    success: true,
    message: `Test email sent to ${recipientEmail}.`,
  }
}

// ---------------------------------------------------------------------------
// Branding colours
// ---------------------------------------------------------------------------

export type BrandingColours = {
  primaryColor: string
  accentColor: string
}

export async function getBrandingColours(): Promise<BrandingColours> {
  await requireInternalUser()
  const [p, a] = await Promise.all([
    db.setting.findUnique({ where: { key: 'brand_primary_color' } }),
    db.setting.findUnique({ where: { key: 'brand_accent_color' } }),
  ])
  return {
    primaryColor: p?.value ?? '#1a1a2e',
    accentColor: a?.value ?? '#0f4c81',
  }
}

export async function saveBrandingColours(data: BrandingColours): Promise<{ success: boolean }> {
  await requirePermission('settings.company')
  await db.$transaction([
    db.setting.upsert({ where: { key: 'brand_primary_color' }, create: { key: 'brand_primary_color', value: data.primaryColor }, update: { value: data.primaryColor } }),
    db.setting.upsert({ where: { key: 'brand_accent_color' }, create: { key: 'brand_accent_color', value: data.accentColor }, update: { value: data.accentColor } }),
  ])
  await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'updated', description: 'Updated branding colours' })
  revalidatePath('/settings/company')
  return { success: true }
}

// ---------------------------------------------------------------------------
// Document Templates
// ---------------------------------------------------------------------------

export type DocumentTemplateData = {
  id?: string
  type: string
  headerNote: string
  footerNote: string
  termsText: string
  customFooter: string
  showLogo: boolean
  showVat: boolean
  showPaymentTerms: boolean
  paymentTermsText: string
}

const TEMPLATE_TYPES = ['sales_order', 'quote', 'purchase_order', 'invoice', 'packing_slip', 'credit_note', 'rfq', 'manufacturing_order']

export async function getDocumentTemplates(): Promise<DocumentTemplateData[]> {
  await requireInternalUser()
  const rows = await db.documentTemplate.findMany({ orderBy: { type: 'asc' } })
  const map = new Map(rows.map((r) => [r.type, r]))

  return TEMPLATE_TYPES.map((type) => {
    const r = map.get(type)
    // The Quote template has a built-in default until one is saved (what the quote PDF prints), so the editor starts from it.
    if (!r && type === 'quote') return { type, ...DEFAULT_QUOTE_TEMPLATE }
    return {
      id: r?.id,
      type,
      headerNote: r?.headerNote ?? '',
      footerNote: r?.footerNote ?? '',
      termsText: r?.termsText ?? '',
      customFooter: r?.customFooter ?? '',
      showLogo: r?.showLogo ?? true,
      showVat: r?.showVat ?? true,
      showPaymentTerms: r?.showPaymentTerms ?? false,
      paymentTermsText: r?.paymentTermsText ?? '',
    }
  })
}

export async function saveDocumentTemplate(data: DocumentTemplateData): Promise<{ success: boolean; error?: string }> {
  await requirePermission('settings.company')
  try {
    await db.documentTemplate.upsert({
      where: { type: data.type },
      create: {
        type: data.type,
        headerNote: data.headerNote || null,
        footerNote: data.footerNote || null,
        termsText: data.termsText || null,
        customFooter: data.customFooter || null,
        showLogo: data.showLogo,
        showVat: data.showVat,
        showPaymentTerms: data.showPaymentTerms,
        paymentTermsText: data.paymentTermsText || null,
      },
      update: {
        headerNote: data.headerNote || null,
        footerNote: data.footerNote || null,
        termsText: data.termsText || null,
        customFooter: data.customFooter || null,
        showLogo: data.showLogo,
        showVat: data.showVat,
        showPaymentTerms: data.showPaymentTerms,
        paymentTermsText: data.paymentTermsText || null,
      },
    })
    const label = data.type.replace(/_/g, ' ')
    await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'updated', description: `Updated ${label} document template` })
    revalidatePath('/settings/company')
    return { success: true }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}
