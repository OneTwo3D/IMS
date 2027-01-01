import { pathToFileURL } from 'node:url'

import { logActivityInTransaction } from '@/lib/activity-log'
import { serializeSettingValue } from '@/lib/settings-store'

/**
 * `npm run cart:secret:set -- --key <k> --by <name> --reason "<text>"`, with the value on standard input.
 *
 * Stores one of the webshop's secrets (the cart engine's two provider keys and the signing secret of its dummy payment provider, and the key of the machine translation of product texts), encrypted as the settings screens store a credential, with an activity-log entry (who, why,
 * which key) in the same transaction. The value is never an argument or an environment variable, so it is not in the shell history or the process
 * list, and neither it nor its length is ever printed. A refused argument is not repeated: it may be the value, put in the wrong place.
 *
 * ADMIN authority is assumed from shell access to the host, as by `settings:set`.
 *
 * Exit codes: 0 ok, 3 usage or refused input, 5 failed.
 */

const KEYS = ['calcurates_website_key', 'dutify_api_key', 'cart_dummy_payment_secret', 'product_translation_api_key']
const VALUE_MAX = 2000
const BY_MAX = 80
const REASON_MAX = 500
const USAGE = `Usage: <command that prints the key> | npm run cart:secret:set -- --key <${KEYS.join('|')}> --by <name> --reason "<text>"`

type CliDb = { $transaction: <T>(fn: (tx: CliTx) => Promise<T>) => Promise<T>; $disconnect?: () => Promise<void> }
type CliTx = Parameters<typeof logActivityInTransaction>[0] & {
  setting: { upsert(args: { where: { key: string }; create: { key: string; value: string }; update: { value: string } }): Promise<unknown> }
}

export type CartSecretCliOptions = {
  argv?: string[]
  db?: CliDb
  isTty?: boolean
  readInput?: () => Promise<string>
  stdout?: Pick<typeof console, 'log'>
  stderr?: Pick<typeof console, 'error'>
  disconnect?: () => Promise<void>
}

async function readStdin(): Promise<string> {
  let text = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    text += chunk
    if (text.length > VALUE_MAX * 2) break // refused below as too long
  }
  return text
}

export async function runCartSecretCli(options: CartSecretCliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? console
  const stderr = options.stderr ?? console
  const refuse = (message: string) => { stderr.error(message); return 3 }
  const args = options.argv ?? process.argv.slice(2)

  const values = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]!
    const value = args[i + 1]
    if (!['--key', '--by', '--reason'].includes(name) || value === undefined || values.has(name)) return refuse(USAGE)
    values.set(name, value)
  }
  const key = values.get('--key') ?? ''
  const by = (values.get('--by') ?? '').trim()
  const reason = (values.get('--reason') ?? '').trim()
  if (!KEYS.includes(key)) return refuse(`--key must be one of: ${KEYS.join(', ')}.`)
  if (!by || by.length > BY_MAX || by.includes('@')) return refuse(`--by must be a name (1-${BY_MAX} characters, not an e-mail address).`)
  if (!reason || reason.length > REASON_MAX) return refuse(`--reason is required (1-${REASON_MAX} characters).`)
  // A value typed at a terminal would be shown on the screen.
  if (options.isTty ?? process.stdin.isTTY) return refuse(`The key is read from standard input and must be piped in. ${USAGE}`)
  if (!options.db && !process.env.DATABASE_URL) return refuse('DATABASE_URL is not set in this command\'s environment. Nothing was written.')

  let db = options.db
  try {
    const secret = (await (options.readInput ?? readStdin)()).trim()
    // Printable ASCII only: the key is sent in a header.
    if (!/^[\x21-\x7e]+$/.test(secret) || secret.length > VALUE_MAX) return refuse('The value on standard input is empty, too long or holds white space or another character that is not printable ASCII. Nothing was written.')
    db ??= (await import('@/lib/db')).db as unknown as CliDb
    const stored = serializeSettingValue(key, secret)
    await db.$transaction(async (tx) => {
      await tx.setting.upsert({ where: { key }, create: { key, value: stored }, update: { value: stored } })
      await logActivityInTransaction(tx, {
        userId: null, entityType: 'SETTING', entityId: key, action: 'cart_secret_set', tag: 'settings',
        description: `${key} was set from the command line by ${by}`, metadata: { by, reason, key },
      })
    })
    stdout.log(`${key} is stored, encrypted. Audit entry written.`)
    return 0
  } catch (error) {
    // Never print the error: it can carry the value or connection details. The class is enough to act on.
    stderr.error(`The key could not be stored${error instanceof Error && error.name ? ` (${error.name})` : ''}. Nothing was committed.`)
    return 5
  } finally {
    if (options.disconnect) await options.disconnect()
    else if (!options.db) await db?.$disconnect?.()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCartSecretCli().then((code) => process.exit(code), () => process.exit(5))
}
