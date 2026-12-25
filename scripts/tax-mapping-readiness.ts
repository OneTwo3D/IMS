#!/usr/bin/env tsx
/**
 * STOREFRONT TAX-MAPPING READINESS (npm run tax:mapping-readiness): lists every WooCommerce tax-rate mapping that is unadopted, names an inactive, re-key-replaced, missing, purchase-only, reverse-charge or Xero-type-less IMS rate, or names an IMS rate whose percentage (or, for a non-zero rate, country) differs from the store rate it records (the same check the
 * readiness gate runs; lib/tax/storefront-mapping-readiness.ts). Read only. Exit 0 = every mapping usable, 1 = the list is not empty, 3 = could not run.
 */
import { lstatSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { accountAllowed, buildVatDiffEnv } from '../lib/tax/vat-difference-cli.ts'

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')

export async function runTaxMappingReadinessCli(argv: readonly string[]): Promise<number> {
  let disconnect: (() => Promise<void>) | null = null
  try {
    const json = argv.length === 1 && argv[0] === '--json'
    if (argv.length > 0 && !json) { process.stderr.write('Usage: npm run tax:mapping-readiness -- [--json]\n'); return 3 }
    let owner: number | null = null
    try { owner = lstatSync(REPO_ROOT).uid } catch { owner = null }
    if (!accountAllowed(typeof process.getuid === 'function' ? process.getuid() : null, owner)) { process.stderr.write('Refused: the account is neither root nor the owner of the checkout.\n'); return 3 }
    if (!process.env.DATABASE_URL) { process.stderr.write('Refused: DATABASE_URL is not set.\n'); return 3 }
    const kept = buildVatDiffEnv(process.env, process.env.HOME ?? '/tmp')
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, kept)
    const [{ db }, { readConfiguredStorefrontTaxMappings }, { assessStorefrontTaxMappings, renderStorefrontMappingFinding }] = await Promise.all([
      import('../lib/db/index.ts'), import('../lib/tax/storefront-mapping-readiness-read.ts'), import('../lib/tax/storefront-mapping-readiness.ts'),
    ])
    disconnect = () => db.$disconnect()
    const { findings, mappingCount } = assessStorefrontTaxMappings(await readConfiguredStorefrontTaxMappings())
    if (json) process.stdout.write(`${JSON.stringify({ mappingCount, findings }, null, 2)}\n`)
    else process.stdout.write(findings.length === 0 ? `All ${mappingCount} storefront tax-rate mapping(s) are adopted and name an active IMS rate.\n` : `${findings.length} finding(s) over ${mappingCount} mapping(s):\n${findings.map((f) => `  ${renderStorefrontMappingFinding(f)}`).join('\n')}\n`)
    return findings.length === 0 ? 0 : 1
  } catch {
    process.stderr.write('The mapping readiness check failed before it reached an outcome: INTERNAL.\n')
    return 3
  } finally {
    if (disconnect) await disconnect().catch(() => undefined)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runTaxMappingReadinessCli(process.argv.slice(2)).then((code) => { process.exitCode = code }, () => { process.exitCode = 3 })
}
