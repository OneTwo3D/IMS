import { pathToFileURL } from 'node:url'

import { budgetedCallsLeft, wholeNumber } from '@/lib/connectors/daily-call-counter'
import { DUTY_CALL_BUDGET } from '@/lib/connectors/dutify/landed-cost-client'
import { db } from '@/lib/db'
import { getMaintenanceModeState } from '@/lib/maintenance-mode'
import { storedMaxOrders, underComparisonLock } from '@/lib/domain/cart/comparison/job'
import { comparisonLivePorts } from '@/lib/domain/cart/comparison/live-ports'
import type { Region } from '@/lib/domain/cart/comparison/region'
import { MAX_ORDERS_PER_RUN, runCartComparison, type CannotCompare, type ComparisonKind, type ComparisonPorts, type OrderSelection } from '@/lib/domain/cart/comparison/run'

/**
 * `npm run cart:compare -- --live [--max <n>]`
 * `npm run cart:compare -- --live --order <sales order id or order number> [--order ...]`
 * `npm run cart:compare -- --replay --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--regions <list>] [--max <n>]`
 *
 * One comparison run by hand (docs/cart-engine.md). Refused in maintenance mode, while either cart switch is off or while another run is going. It reads the connected
 * shop, asks Calcurates (LIVE only) and Dutify, which bills each request, and writes comparison rows. Prints ids, verdicts and code words only.
 * Exit codes: 0 done, 3 usage or refused, 5 stopped, errors or failed.
 */

const USAGE = 'Usage: npm run cart:compare -- --live [--max <n>]\n'
  + '       npm run cart:compare -- --live --order <sales order id or order number> [--order ...]   (orders given up after an error)\n'
  + '       npm run cart:compare -- --replay --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--regions <list>] [--max <n>]\n'
  + `<n> is 1 to ${MAX_ORDERS_PER_RUN}. Regions, separated by commas (without --regions: all): GB, EU_PRIVATE, EU_BUSINESS, US, CH, NO, OTHER.`
const REGIONS: readonly Region[] = ['GB', 'EU_PRIVATE', 'US', 'EU_BUSINESS', 'CH', 'NO', 'OTHER']

type Arguments = { kind: ComparisonKind; max?: number; selection?: OrderSelection; orders?: string[] }

/** A day of the calendar as its first instant in UTC, or null. */
function dayOf(text: string | undefined): Date | null {
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null
  const day = new Date(`${text}T00:00:00.000Z`)
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === text ? day : null
}

/** `refused`: what to say beside the usage. */
function parseArguments(argv: readonly string[]): Arguments | { refused: string } | null {
  const values: Record<string, string> = {}
  const flags: ComparisonKind[] = []
  const orders: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--live' || arg === '--replay') flags.push(arg === '--live' ? 'LIVE' : 'REPLAY')
    else if (arg === '--order' && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) orders.push(argv[++i]!)
    else if (['--max', '--from', '--to', '--regions'].includes(arg) && i + 1 < argv.length && !Object.hasOwn(values, arg)) values[arg] = argv[++i]!
    else return null
  }
  if (flags.length !== 1) return null
  const max = values['--max'] === undefined ? undefined : wholeNumber(values['--max'])
  if (max === null || (max !== undefined && (max < 1 || max > MAX_ORDERS_PER_RUN))) return null
  const kind = flags[0]!
  if (orders.length > 0) {
    // Named orders are all judged, so there is no cap to give; only a new order can be given up.
    const other = ['--max', '--from', '--to', '--regions'].some((key) => Object.hasOwn(values, key))
    return kind !== 'LIVE' || other || orders.length > MAX_ORDERS_PER_RUN ? null : { kind, max: orders.length, orders }
  }
  if (kind === 'LIVE') return ['--from', '--to', '--regions'].some((key) => Object.hasOwn(values, key)) ? null : { kind, max }
  const [from, to] = [dayOf(values['--from']), dayOf(values['--to'])]
  if (!from || !to || from > to) return null
  const regions = (values['--regions'] ?? '').split(',').map((region) => region.trim()).filter(Boolean)
  if (Object.hasOwn(values, '--regions') && regions.length === 0) return { refused: `--regions names no region. Allowed: ${REGIONS.join(', ')}.` }
  if (!regions.every((region): region is Region => (REGIONS as readonly string[]).includes(region))) return null
  return { kind, max, selection: { from, to: new Date(to.getTime() + 86_400_000 - 1), regions } }
}

/** What the day's budget of billed duty calls still allows the comparison run and the staff test quotes, as the client counts it. */
export async function dutyCallsLeft(now: Date, client: Pick<typeof db, 'setting'> = db): Promise<{ left: number; budget: number }> {
  return budgetedCallsLeft(client, { ...DUTY_CALL_BUDGET, now })
}

export type CartCompareCliOptions = {
  argv?: readonly string[]
  now?: Date
  stdout?: Pick<Console, 'log'>
  stderr?: Pick<Console, 'error'>
  /** Test seams. Absent: the switches and the lock, the live ports, the run, and the stored figures. */
  under?: typeof underComparisonLock
  ports?: () => ComparisonPorts
  run?: typeof runCartComparison
  dutyLeft?: (now: Date) => Promise<{ left: number; budget: number }>
  maxOrders?: () => Promise<number>
  maintenance?: () => Promise<{ enabled: boolean }>
  disconnect?: () => Promise<void>
}

const LACKING: Record<CannotCompare['missing'][number], string> = {
  shop_link: 'no WooCommerce shop link (a hand-made link does not count)',
  creation_date: 'no creation date',
}

export async function runCartCompareCli(options: CartCompareCliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? console
  const stderr = options.stderr ?? console
  const now = options.now ?? new Date()
  const args = parseArguments(options.argv ?? process.argv.slice(2))
  if (!args || 'refused' in args) {
    if (args) stderr.error(args.refused)
    stderr.error(USAGE)
    return 3
  }
  try {
    // As the route: during a restore or a migration nothing is read or written.
    if ((await (options.maintenance ?? getMaintenanceModeState)()).enabled) {
      stderr.error('Refused: the system is in maintenance mode.')
      return 3
    }
    const result = await (options.under ?? underComparisonLock)(async (lockLost) => {
      const { left, budget } = await (options.dutyLeft ?? dutyCallsLeft)(now)
      stdout.log(`Dutify calls left today: ${left} of ${budget}`)
      const ports = (options.ports ?? comparisonLivePorts)()
      const printed: ComparisonPorts = {
        ...ports,
        save: async (row) => {
          await ports.save(row)
          stdout.log([row.salesOrderId, row.status, row.cause ?? row.skipReason, row.marks.length > 0 ? `marks: ${row.marks.join(',')}` : null].filter(Boolean).join(' '))
        },
      }
      const maxOrders = args.max ?? (await (options.maxOrders ?? storedMaxOrders)())
      return (options.run ?? runCartComparison)(printed, { kind: args.kind, maxOrders, now, selection: args.selection, lockLost, ...(args.orders && { orders: args.orders }) })
    })
    if (typeof result.skipped === 'string') {
      stderr.error(result.skipped === 'switch_off'
        ? 'Refused: cart_engine_enabled and cart_comparison_enabled both have to be true.'
        : 'Refused: a comparison run is already going.')
      return 3
    }
    for (const id of result.notGivenUp ?? []) stdout.log(`${id} is not an order given up after an error`)
    for (const { id, missing } of result.cannotCompare ?? []) {
      stdout.log(`${id} was given up after an error but cannot be judged again: it has ${missing.map((what) => LACKING[what]).join(' and ')}`)
    }
    stdout.log(JSON.stringify(result))
    if (result.more) stdout.log('Orders of this selection that were never replayed are left.')
    return result.stopped !== null || result.errors > 0 ? 5 : 0
  } catch (error) {
    // Never print the error: it can carry an address, a coupon code or connection details. The class is enough to act on.
    stderr.error(`The comparison run failed${error instanceof Error && error.name ? ` (${error.name})` : ''}.`)
    return 5
  } finally {
    if (options.disconnect) await options.disconnect()
    else await db.$disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCartCompareCli().then((code) => process.exit(code), () => process.exit(5))
}
