import { execFileSync } from 'node:child_process'
import { expect, test, type Page } from '@playwright/test'
import { uniqueSuffix } from './helpers'

test.describe.configure({ mode: 'serial' })

const databaseUrl = process.env.DATABASE_URL!

function psql(query: string) {
  return execFileSync('psql', [databaseUrl, '-At', '-F', '|', '-c', query], {
    encoding: 'utf8',
  }).trim()
}

function resetOnboardingState() {
  psql(`
    update organisations
    set
      name = 'onetwoInventory',
      "legalName" = null,
      "vatNumber" = null,
      "companyNumber" = null,
      "addressLine1" = null,
      "addressLine2" = null,
      city = null,
      county = null,
      postcode = null,
      country = 'GB',
      phone = null,
      email = null,
      website = null,
      "logoUrl" = null,
      "documentLogoUrl" = null
    where id = 'default';

    delete from settings
    where key in ('onboarding_complete', 'onboarding_dismissed', 'onboarding_current_step', 'onboarding_skipped_steps');

    insert into settings(key, value, "updatedAt")
    values
      ('onboarding_complete', 'false', now()),
      ('onboarding_dismissed', 'false', now()),
      ('onboarding_current_step', 'company', now())
    on conflict (key) do update
    set value = excluded.value, "updatedAt" = now();
  `)
}

function inputForTextLabel(page: Page, label: string) {
  return page.locator(`label:has-text("${label}") + input`)
}

test.describe('onboarding workflow', () => {
  test.beforeEach(() => {
    resetOnboardingState()
  })

  test.afterEach(() => {
    resetOnboardingState()
  })

  test('company step next button saves and advances', async ({ page }) => {
    const companyName = `E2E Next ${uniqueSuffix()}`

    await page.goto('/dashboard')
    await page.getByRole('link', { name: /complete setup/i }).click()
    await page.waitForURL('**/onboarding')
    await expect(page.getByRole('heading', { name: 'Company Details' })).toBeVisible()
    await expect(page.getByRole('button', { name: /^Next$/ })).toBeDisabled()

    await inputForTextLabel(page, 'Company Name').fill(companyName)
    await expect(page.getByRole('button', { name: /^Next$/ })).toBeEnabled()
    await page.getByRole('button', { name: /^Next$/ }).click()

    await expect(page.getByRole('heading', { name: 'Currency & Financial Year' })).toBeVisible()
    expect(psql(`select name from organisations where id = 'default' limit 1;`)).toBe(companyName)
    await expect.poll(() => psql(`select value from settings where key = 'onboarding_current_step' limit 1;`)).toBe('currency')
  })

  test('admin can resume onboarding from the dashboard banner and complete the wizard', async ({ page }) => {
    const companyName = `E2E Onboarding ${uniqueSuffix()}`

    await page.goto('/dashboard')
    await expect(page.getByText('Complete the setup wizard to configure your company')).toBeVisible()
    await page.getByRole('link', { name: /complete setup/i }).click()

    await page.waitForURL('**/onboarding')
    await expect(page.getByRole('heading', { name: 'Company Details' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'All Done' })).toBeDisabled()
    await expect(page.getByRole('button', { name: /^Next$/ })).toBeDisabled()

    await inputForTextLabel(page, 'Company Name').fill(companyName)
    await expect(page.getByRole('button', { name: /^Next$/ })).toBeEnabled()
    await page.getByRole('button', { name: /^Next$/ }).click()
    await expect(page.getByRole('heading', { name: 'Currency & Financial Year' })).toBeVisible()
    await expect(page.getByText(/Base currency is locked to/i)).toBeVisible()

    // audit-wrwr: integrations now precedes tax.
    await page.getByRole('button', { name: /^Next$/ }).click()
    await expect(page.getByRole('heading', { name: 'Integrations', exact: true })).toBeVisible()
    // An optional step with nothing on it never blocks: its one button says what pressing it does.
    await page.getByRole('button', { name: 'Skip for now' }).click()

    await expect(page.getByRole('heading', { name: 'Tax Rates' })).toBeVisible()
    await page.getByRole('button', { name: 'Skip for now' }).click()

    // The next three may already be set up by earlier specs, in which case the button reads Next.
    const passOn = page.getByRole('button', { name: /^(Skip for now|Next)$/ })
    await expect(page.getByRole('heading', { name: 'Warehouses' }).first()).toBeVisible()
    await passOn.click()
    await expect(page.getByRole('heading', { name: 'Import Products' })).toBeVisible()
    await passOn.click()
    await expect(page.getByRole('heading', { name: 'Opening Stock' })).toBeVisible()
    await passOn.click()
    await expect(page.getByRole('heading', { name: 'Setup Complete' })).toBeVisible()
    const summary = page.getByRole('list', { name: 'Setup steps' })
    await expect(summary.getByRole('listitem').filter({ hasText: 'Integrations' })).toContainText('Skipped')
    await expect(summary.getByRole('listitem').filter({ hasText: 'Tax Rates' })).toContainText('Skipped')

    await page.getByRole('button', { name: /go to dashboard/i }).click()
    await page.waitForURL('**/dashboard')
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()
    await expect(page.getByText('Complete the setup wizard to configure your company')).toHaveCount(0)

    expect(psql(`select value from settings where key = 'onboarding_complete' limit 1;`)).toBe('true')
    expect(psql(`select name from organisations where id = 'default' limit 1;`)).toBe(companyName)

    // Opening the wizard again says so instead of redirecting.
    await page.goto('/onboarding')
    await expect(page.getByRole('heading', { name: 'Setup is already complete' })).toBeVisible()
  })
})
