// A script-like child for xero-script-budget.test.ts: reserves 50 calls on a recording connection, sends 3, then waits to be interrupted.
import { appendFileSync } from 'node:fs'
import { reserveScriptXeroBudget } from '../../../scripts/lib/xero-script-budget.ts'

const BUCKET = `${new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString().slice(0, 19)}.000000`
const logFile = process.env.BUDGET_LOG as string
const mode = process.env.CHILD_MODE ?? 'wait'
const open = async () => ({
  client: {
    async query(sql: string, values: unknown[] = []) {
      appendFileSync(logFile, `${JSON.stringify({ sql: sql.replace(/\s+/g, ' ').trim().slice(0, 60), values })}\n`)
      if (/^SELECT COALESCE\(SUM/.test(sql)) return { rows: [{ used: 0 }] }
      if (/INSERT INTO "xero_api_call_budget"/.test(sql)) return { rows: [{ bucket_start: BUCKET }] }
      return { rows: [] }
    },
  },
  close: async () => undefined,
})

async function main() {
  const budget = await reserveScriptXeroBudget('tenant-1', 50, { open, limit: 950, log: () => undefined })
  for (let i = 0; i < 3; i += 1) await budget.beforeRequest()
  console.log('READY')
  if (mode === 'throw') setTimeout(() => { throw new Error('boom') }, 50)
  setInterval(() => undefined, 1000)
}
void main()
