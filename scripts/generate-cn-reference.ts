/**
 * Regenerate the yearly EU CN8 code lists consumed by lib/trade/cn-validate.ts.
 *
 * Source of truth: every lib/trade/cn-reference/cnYYYY.csv (a copy of the hs-code-woo plugin's
 * cn-reference/cnYYYY.csv — keep the two in sync when a CN list is added or updated).
 * Output: cnYYYY-codes.json beside each CSV (a sorted JSON array of declarable CN8 codes).
 *
 * Columns: code,description,status,superseded_by. Only `description` is quoted / may contain
 * commas, so after splitting on ',' the `code` is field 0 and `status` is the second-from-last
 * field (superseded_by, a bare CN code or empty, is last). No CSV row spans multiple lines
 * (row count == line count), so line-based parsing is safe. Only `status: current` codes are
 * emitted (parity with the plugin — a superseded/absent code is not declarable).
 *
 * Run: npm run cli -- ... is not wired; invoke directly with `npx tsx scripts/generate-cn-reference.ts`.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const REF_DIR = join(process.cwd(), 'lib', 'trade', 'cn-reference')

function generate(csvName: string): void {
  const jsonPath = join(REF_DIR, csvName.replace(/\.csv$/, '-codes.json'))
  const lines = readFileSync(join(REF_DIR, csvName), 'utf8').split(/\r?\n/)
  const header = lines.shift() ?? ''
  if (header.split(',').join(',') !== 'code,description,status,superseded_by') {
    throw new Error(`Unexpected CN reference header: ${header}`)
  }

  const unquote = (value: string): string => value.trim().replace(/^"|"$/g, '').trim()

  const codes = new Set<string>()
  for (const line of lines) {
    if (!line.trim()) continue
    const fields = line.split(',')
    // description (field 1) is the only comma-bearing field; status is second-from-last.
    const code = unquote(fields[0] ?? '')
    const status = unquote(fields[fields.length - 2] ?? 'current')
    if (!/^\d{8}$/.test(code)) {
      throw new Error(`Non-8-digit CN code in reference: "${code}"`)
    }
    if (status === 'current') codes.add(code)
  }

  const sorted = [...codes].sort()
  writeFileSync(jsonPath, `${JSON.stringify(sorted)}\n`, 'utf8')
  // eslint-disable-next-line no-console
  console.log(`Wrote ${sorted.length} CN8 codes to ${jsonPath}`)
}

for (const name of readdirSync(REF_DIR).filter((n) => /^cn\d{4}\.csv$/.test(n)).sort()) generate(name)
