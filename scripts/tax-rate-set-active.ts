#!/usr/bin/env tsx
/**
 * SWITCH AN INACTIVE TAX RATE ON (npm run tax:rate-set-active): see lib/tax/set-tax-rate-active.ts. Dry run by default; --apply writes. Reads and writes only the IMS database; never calls WooCommerce or Xero.
 *
 * HARDENING (as scripts/tax-mapping-repoint.ts): the process environment is REPLACED by a short whitelist before the application's database client is imported; the account must be root or the
 * checkout's owner; an argument that looks like a credential is refused. Exit codes: see lib/tax/set-tax-rate-active-cli.ts.
 */
import { lstatSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { parseSetActiveArgs, renderSetActivePlan, renderSetActiveResult, renderSetActiveUsage } from '../lib/tax/set-tax-rate-active-cli.ts'
import { accountAllowed, buildVatDiffEnv } from '../lib/tax/vat-difference-cli.ts'

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const CREDENTIAL_SHAPE = /[a-z][a-z0-9+.-]*:\/\/|(?:password|passwd|pwd|secret|token|apikey|api_key)\s*[=:]/i

function replaceProcessEnv(env: Record<string, string>): void {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
}

export async function runTaxRateSetActiveCli(argv: readonly string[]): Promise<number> {
  const out = (text: string): void => { process.stdout.write(`${text}\n`) }
  const err = (text: string): void => { process.stderr.write(`${text}\n`) }
  let disconnect: (() => Promise<void>) | null = null
  try {
    if (argv.some((a) => CREDENTIAL_SHAPE.test(a))) { err('Refused: an argument looks like it carries a credential.'); return 3 }
    const args = parseSetActiveArgs(argv)
    if ('code' in args) { err(`Refused: ${args.code}\n${renderSetActiveUsage()}`); return 3 }
    if (args.help) { out(renderSetActiveUsage()); return 0 }
    let owner: number | null = null
    try { owner = lstatSync(REPO_ROOT).uid } catch { owner = null }
    if (!accountAllowed(typeof process.getuid === 'function' ? process.getuid() : null, owner)) { err('Refused: the account is neither root nor the owner of the checkout.'); return 3 }
    if (!process.env.DATABASE_URL) { err('Refused: DATABASE_URL is not set.'); return 3 }
    replaceProcessEnv(buildVatDiffEnv(process.env, process.env.HOME ?? '/tmp'))
    const [{ db }, lib] = await Promise.all([import('../lib/db/index.ts'), import('../lib/tax/set-tax-rate-active.ts')])
    disconnect = () => db.$disconnect()
    const handle = db as unknown as Parameters<typeof lib.previewSetTaxRateActive>[0] & Parameters<typeof lib.applySetTaxRateActive>[0]
    if (!args.apply) {
      const plan = await lib.previewSetTaxRateActive(handle, args.id, args.operator)
      out(args.json ? JSON.stringify(plan, null, 2) : renderSetActivePlan(plan))
      return plan.refusal === null ? 0 : 1
    }
    const result = await lib.applySetTaxRateActive(handle, args.id, args.operator)
    out(args.json ? JSON.stringify(result, null, 2) : renderSetActiveResult(result))
    return result.outcome === 'APPLIED' ? 0 : 2
  } catch {
    err('Switching the tax rate on failed before it reached an outcome: INTERNAL. Run the dry run again to see the state of the rate.')
    return 3
  } finally {
    if (disconnect) await disconnect().catch(() => undefined)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runTaxRateSetActiveCli(process.argv.slice(2)).then((code) => { process.exitCode = code }, () => { process.exitCode = 3 })
}
