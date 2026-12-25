#!/usr/bin/env tsx
/**
 * RE-POINT STOREFRONT TAX-RATE MAPPINGS AT ACTIVE IMS RATES (npm run tax:mapping-repoint): see lib/tax/storefront-mapping-repoint.ts. Dry run by default; --apply --confirm <digest> writes the plan
 * the dry run printed. Reads and writes only the IMS database; never calls WooCommerce or Xero.
 *
 * HARDENING (as scripts/tax-rekey.ts): the process environment is REPLACED by a short whitelist before the application's database client is imported; the account must be root or the checkout's
 * owner; an argument that looks like a credential is refused. Exit codes: see lib/tax/storefront-mapping-repoint-cli.ts.
 */
import { lstatSync } from 'node:fs'
import { hostname, userInfo } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { parseRepointArgs, renderRepointApply, renderRepointPlan, renderRepointUsage } from '../lib/tax/storefront-mapping-repoint-cli.ts'
import { accountAllowed, buildVatDiffEnv } from '../lib/tax/vat-difference-cli.ts'

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const CREDENTIAL_SHAPE = /[a-z][a-z0-9+.-]*:\/\/|(?:password|passwd|pwd|secret|token|apikey|api_key)\s*[=:]/i

function replaceProcessEnv(env: Record<string, string>): void {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
}

export async function runTaxMappingRepointCli(argv: readonly string[]): Promise<number> {
  const out = (text: string): void => { process.stdout.write(`${text}\n`) }
  const err = (text: string): void => { process.stderr.write(`${text}\n`) }
  let disconnect: (() => Promise<void>) | null = null
  try {
    if (argv.some((a) => CREDENTIAL_SHAPE.test(a))) { err('Refused: an argument looks like it carries a credential.'); return 3 }
    const args = parseRepointArgs(argv)
    if ('code' in args) { err(`Refused: ${args.code}\n${renderRepointUsage()}`); return 3 }
    if (args.help) { out(renderRepointUsage()); return 0 }
    let owner: number | null = null
    try { owner = lstatSync(REPO_ROOT).uid } catch { owner = null }
    if (!accountAllowed(typeof process.getuid === 'function' ? process.getuid() : null, owner)) { err('Refused: the account is neither root nor the owner of the checkout.'); return 3 }
    if (!process.env.DATABASE_URL) { err('Refused: DATABASE_URL is not set.'); return 3 }
    replaceProcessEnv(buildVatDiffEnv(process.env, process.env.HOME ?? '/tmp'))
    const [{ db }, lib] = await Promise.all([import('../lib/db/index.ts'), import('../lib/tax/storefront-mapping-repoint.ts')])
    disconnect = () => db.$disconnect()
    const handle = db as unknown as Parameters<typeof lib.previewStorefrontMappingRepoint>[0]
    if (!args.apply) {
      const plan = await lib.previewStorefrontMappingRepoint(handle, args.choices, { acceptCategoryDifference: args.acceptCategoryDifference })
      out(args.json ? JSON.stringify(plan, null, 2) : renderRepointPlan(plan))
      return plan.refused === 0 ? 0 : 1
    }
    const result = await lib.applyStorefrontMappingRepoint(handle, args.choices, args.confirm!, { osUser: userInfo().username, host: hostname() }, { acceptCategoryDifference: args.acceptCategoryDifference })
    out(args.json ? JSON.stringify(result, null, 2) : renderRepointApply(result))
    return result.outcome === 'APPLIED' ? 0 : 2
  } catch {
    err('The mapping re-point failed before it reached an outcome: INTERNAL. Run the dry run again to see the state of the mappings.')
    return 3
  } finally {
    if (disconnect) await disconnect().catch(() => undefined)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runTaxMappingRepointCli(process.argv.slice(2)).then((code) => { process.exitCode = code }, () => { process.exitCode = 3 })
}
