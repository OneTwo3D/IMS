// A script-like child for xero-script-budget.test.ts: reserves 50 calls on a recording connection, sends 3, then waits to be interrupted.
import { appendFileSync } from 'node:fs'
import { askOnce } from '../../../scripts/lib/ask-once.ts'
import { reserveScriptXeroBudget } from '../../../scripts/lib/xero-script-budget.ts'

const BUCKET = `${new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString().slice(0, 19)}.000000`
const logFile = process.env.BUDGET_LOG as string
const mode = process.env.CHILD_MODE ?? 'wait'
const open = async () => {
  if (mode === 'during') { console.log('READY'); await new Promise((r) => setTimeout(r, 400)) } // the signal arrives while the reservation is being made
  return {
  client: {
    async query(sql: string, values: unknown[] = []) {
      appendFileSync(logFile, `${JSON.stringify({ sql: sql.replace(/\s+/g, ' ').trim().slice(0, 60), values })}\n`)
      if (/^SELECT COALESCE\(SUM/.test(sql)) return { rows: [{ used: 0 }] }
      if (/INSERT INTO "xero_api_call_budget"/.test(sql)) return { rows: [{ bucket_start: BUCKET }] }
      return { rows: [] }
    },
  },
  close: async () => undefined,
  }
}

async function main() {
  const budget = await reserveScriptXeroBudget('tenant-1', 50, { open, limit: 950, log: () => undefined, now: () => new Date(Date.parse(`${BUCKET}Z`) + 30 * 60_000) })
  for (let i = 0; i < 3; i += 1) await budget.beforeRequest()
  if (mode === 'ask') {
    // the prompt path of remove-xero-live-e2e-footprint: not a terminal and no flag -> refuse; a terminal -> ask once
    try {
      if (!process.stdin.isTTY) throw new Error('Stopped before the first write: stdin is not a terminal')
      console.log('READY')
      const a = await askOnce('Type partial: ')
      console.log(`ANSWER ${a}`)
      setInterval(() => undefined, 1000)
      return
    } catch (e) {
      console.error(`FAILED: ${(e as Error).message}`)
      await budget.finish()
      process.exit(1)
    }
  }
  console.log('READY')
  if (mode === 'throw') setTimeout(() => { throw new Error('boom') }, 50)
  setInterval(() => undefined, 1000)
}
void main()
