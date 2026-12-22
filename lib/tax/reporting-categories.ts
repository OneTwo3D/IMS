/**
 * The VAT reporting categories of `TaxRate.reportingCategory` that are not scheme markers. A rate sold under a scheme carries one of `SCHEME_CATEGORIES`
 * (lib/tax/eu-vat-seed.ts) instead. Pure: safe to import from a client component.
 */
export const VAT_REPORTING_CATEGORIES = ['DOMESTIC', 'REVERSE_CHARGE', 'EC_SALES', 'OSS'] as const
