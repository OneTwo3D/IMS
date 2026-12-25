import { pathToFileURL } from 'node:url'

import type { logActivityInTransaction } from '@/lib/activity-log'

/**
 * `npm run --silent shop-api:credential -- create --name <name> --by <who> --reason "<why>"`
 * `npm run --silent shop-api:credential -- revoke --id <id> --by <who> --reason "<why>"`
 * `npm run --silent shop-api:credential -- list`
 *
 * The service credentials of the shop API (docs/cart-engine.md, "Shop API: access"). `create` prints the new token alone on standard output,
 * once; only its hash is stored, so a lost token is replaced by a new credential. No hash is ever printed, and a refused argument is not
 * repeated: it may be a token put in the wrong place. Without `--silent` npm writes its own lines, with every argument, to standard output.
 *
 * Creating and revoking write an activity-log entry (who, why, name and id; never the token or its hash) in the same transaction.
 *
 * ADMIN authority is assumed from shell access to the host, as by `settings:set`.
 *
 * Exit codes: 0 ok, 3 usage or refused input, 5 failed.
 */

const NAME_MAX = 60
const BY_MAX = 80
const REASON_MAX = 500
/** How every shop token begins (lib/domain/cart/http/service-auth.ts, not loaded before the database is known to be there). */
const TOKEN_PREFIX = 'o3dshop_'
/** Characters a name may not hold: control, format (invisible, direction-changing), unpaired surrogate, line and paragraph separators. */
const NOT_ON_ONE_LINE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
const USAGE = 'Usage: npm run --silent shop-api:credential -- create --name <name> --by <who> --reason "<why>"\n'
  + '       npm run --silent shop-api:credential -- revoke --id <id> --by <who> --reason "<why>"\n'
  + '       npm run --silent shop-api:credential -- list'

type Credential = { id: string; name: string; createdAt: Date; lastSeenAt: Date | null; revokedAt: Date | null }
type CliTx = Parameters<typeof logActivityInTransaction>[0] & {
  shopApiClient: {
    create(args: { data: { name: string; tokenHash: string } }): Promise<{ id: string }>
    updateMany(args: { where: { id: string; revokedAt: null }; data: { revokedAt: Date } }): Promise<{ count: number }>
    findUnique(args: { where: { id: string }; select: { name: true; revokedAt: true } }): Promise<{ name: string; revokedAt: Date | null } | null>
    findMany(args: { select: Record<keyof Credential, true>; orderBy: { createdAt: 'asc' } }): Promise<Credential[]>
  }
}
type CliDb = Pick<CliTx, 'shopApiClient'> & { $transaction: <T>(fn: (tx: CliTx) => Promise<T>) => Promise<T>; $disconnect?: () => Promise<void> }

export type ShopApiCredentialCliOptions = {
  argv?: string[]
  db?: CliDb
  now?: Date
  stdout?: Pick<typeof console, 'log'>
  stderr?: Pick<typeof console, 'error'>
  disconnect?: () => Promise<void>
}

type Who = { by: string; reason: string }
type Command = ({ kind: 'create'; name: string } & Who) | ({ kind: 'revoke'; id: string } & Who) | { kind: 'list' }

/** The verb's options, each once with a value, and no other. */
function parse([verb, ...args]: string[]): Command | null {
  if (verb === 'list') return args.length === 0 ? { kind: 'list' } : null
  if (verb !== 'create' && verb !== 'revoke') return null
  const own = verb === 'create' ? '--name' : '--id'
  const values = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i]!
    const value = args[i + 1]
    if (![own, '--by', '--reason'].includes(option) || value === undefined || values.has(option)) return null
    values.set(option, value)
  }
  const subject = values.get(own)
  const by = values.get('--by')?.trim()
  const reason = values.get('--reason')?.trim()
  if (subject === undefined || by === undefined || reason === undefined) return null
  return verb === 'create' ? { kind: 'create', name: subject.trim(), by, reason } : { kind: 'revoke', id: subject, by, reason }
}

async function audit(tx: CliTx, what: 'created' | 'revoked', credential: { id: string; name: string }, { by, reason }: Who): Promise<void> {
  const { logActivityInTransaction } = await import('@/lib/activity-log')
  const { id, name } = credential
  await logActivityInTransaction(tx, {
    userId: null, entityType: 'SETTING', entityId: id, action: `shop_api_credential_${what}`, tag: 'settings',
    description: `Shop API credential "${name}" was ${what} from the command line by ${by}`, metadata: { by, reason, name, id },
  })
}

export async function runShopApiCredentialCli(options: ShopApiCredentialCliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? console
  const stderr = options.stderr ?? console
  const refuse = (message: string) => { stderr.error(message); return 3 }
  const command = parse(options.argv ?? process.argv.slice(2))
  if (!command) return refuse(USAGE)
  // Each of these is stored and printed again: a token pasted into one would end up in the activity log.
  const written = command.kind === 'list' ? [] : [command.by, command.reason, command.kind === 'create' ? command.name : '']
  if (written.some((value) => value.toLowerCase().includes(TOKEN_PREFIX))) return refuse('A value holds a shop token. Give --name, --by and --reason without it.')
  if (command.kind === 'create' && (command.name === '' || [...command.name].length > NAME_MAX || NOT_ON_ONE_LINE.test(command.name))) {
    return refuse(`--name must be 1 to ${NAME_MAX} characters on one line.`)
  }
  if (command.kind !== 'list') {
    if (!command.by || command.by.length > BY_MAX || command.by.includes('@') || NOT_ON_ONE_LINE.test(command.by)) {
      return refuse(`--by must be a name (1-${BY_MAX} characters on one line, not an e-mail address).`)
    }
    if (!command.reason || command.reason.length > REASON_MAX || NOT_ON_ONE_LINE.test(command.reason)) return refuse(`--reason is required (1-${REASON_MAX} characters on one line).`)
  }
  if (!options.db && !process.env.DATABASE_URL) return refuse('DATABASE_URL is not set in this command\'s environment. Nothing was read or written.')

  let db = options.db
  try {
    db ??= (await import('@/lib/db')).db as unknown as CliDb
    if (command.kind === 'create') {
      const { hashShopToken, newShopToken } = await import('@/lib/domain/cart/http/service-auth')
      const token = newShopToken()
      let id: string
      try {
        id = await db.$transaction(async (tx) => {
          const row = await tx.shopApiClient.create({ data: { name: command.name, tokenHash: hashShopToken(token) } })
          await audit(tx, 'created', { id: row.id, name: command.name }, command)
          return row.id
        })
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== 'P2002') throw error
        return refuse('That name is already in use (a revoked credential keeps its name). Nothing was created.')
      }
      stderr.error(`Credential ${id} created. Its token follows on standard output. It is shown only now: store it at once.`)
      stdout.log(token)
      return 0
    }
    if (command.kind === 'revoke') {
      const { revoked, found } = await db.$transaction(async (tx) => {
        const { count } = await tx.shopApiClient.updateMany({ where: { id: command.id, revokedAt: null }, data: { revokedAt: options.now ?? new Date() } })
        const found = await tx.shopApiClient.findUnique({ where: { id: command.id }, select: { name: true, revokedAt: true } })
        if (count === 1) await audit(tx, 'revoked', { id: command.id, name: found!.name }, command)
        return { revoked: count === 1, found }
      })
      if (revoked) {
        stdout.log('The credential is revoked.')
        return 0
      }
      if (!found?.revokedAt) return refuse('No credential has that id. Nothing was changed.')
      stdout.log(`That credential was already revoked at ${found.revokedAt.toISOString()}. Nothing was changed.`)
      return 0
    }
    const rows = await db.shopApiClient.findMany({
      select: { id: true, name: true, createdAt: true, lastSeenAt: true, revokedAt: true },
      orderBy: { createdAt: 'asc' },
    })
    if (rows.length === 0) stdout.log('No credentials.')
    for (const row of rows) {
      const state = row.revokedAt ? `revoked ${row.revokedAt.toISOString()}` : 'active'
      stdout.log(`${row.id}  ${row.name}  created ${row.createdAt.toISOString()}  last seen ${row.lastSeenAt?.toISOString() ?? 'never'}  ${state}`)
    }
    return 0
  } catch (error) {
    // Never print the error: it can carry connection details. The class is enough to act on.
    stderr.error(`The command failed${error instanceof Error && error.name ? ` (${error.name})` : ''}.`)
    return 5
  } finally {
    if (options.disconnect) await options.disconnect()
    else if (!options.db) await db?.$disconnect?.()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runShopApiCredentialCli().then((code) => process.exit(code), () => process.exit(5))
}
