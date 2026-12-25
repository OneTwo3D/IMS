import { pathToFileURL } from 'node:url'

/**
 * `npm run shop-api:credential -- create --name <name>`
 * `npm run shop-api:credential -- revoke --id <id>`
 * `npm run shop-api:credential -- list`
 *
 * The service credentials of the shop API (docs/cart-engine.md, "Shop API: access"). `create` prints the new token alone on standard output,
 * once; only its hash is stored, so a lost token is replaced by a new credential. No hash is ever printed, and a refused argument is not
 * repeated: it may be a token put in the wrong place.
 *
 * ADMIN authority is assumed from shell access to the host, as by `settings:set`.
 *
 * Exit codes: 0 ok, 3 usage or refused input, 5 failed.
 */

const NAME_MAX = 60
const USAGE = 'Usage: npm run shop-api:credential -- create --name <name>\n'
  + '       npm run shop-api:credential -- revoke --id <id>\n'
  + '       npm run shop-api:credential -- list'

type Credential = { id: string; name: string; createdAt: Date; lastSeenAt: Date | null; revokedAt: Date | null }
type CliDb = {
  shopApiClient: {
    create(args: { data: { name: string; tokenHash: string } }): Promise<{ id: string }>
    updateMany(args: { where: { id: string; revokedAt: null }; data: { revokedAt: Date } }): Promise<{ count: number }>
    findUnique(args: { where: { id: string }; select: { revokedAt: true } }): Promise<{ revokedAt: Date | null } | null>
    findMany(args: { select: Record<keyof Credential, true>; orderBy: { createdAt: 'asc' } }): Promise<Credential[]>
  }
  $disconnect?: () => Promise<void>
}

export type ShopApiCredentialCliOptions = {
  argv?: string[]
  db?: CliDb
  now?: Date
  stdout?: Pick<typeof console, 'log'>
  stderr?: Pick<typeof console, 'error'>
  disconnect?: () => Promise<void>
}

type Command = { kind: 'create'; name: string } | { kind: 'revoke'; id: string } | { kind: 'list' }

function parse(args: string[]): Command | null {
  const [verb, option, value, ...rest] = args
  if (verb === 'list' && option === undefined) return { kind: 'list' }
  if (value === undefined || rest.length > 0) return null
  if (verb === 'create' && option === '--name') return { kind: 'create', name: value.trim() }
  if (verb === 'revoke' && option === '--id') return { kind: 'revoke', id: value }
  return null
}

export async function runShopApiCredentialCli(options: ShopApiCredentialCliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? console
  const stderr = options.stderr ?? console
  const refuse = (message: string) => { stderr.error(message); return 3 }
  const command = parse(options.argv ?? process.argv.slice(2))
  if (!command) return refuse(USAGE)
  if (command.kind === 'create' && (command.name === '' || [...command.name].length > NAME_MAX || /[\p{Cc}\p{Cs}]/u.test(command.name))) {
    return refuse(`--name must be 1 to ${NAME_MAX} characters on one line.`)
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
        ({ id } = await db.shopApiClient.create({ data: { name: command.name, tokenHash: hashShopToken(token) } }))
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== 'P2002') throw error
        return refuse('That name is already in use (a revoked credential keeps its name). Nothing was created.')
      }
      stderr.error(`Credential ${id} created. Its token follows on standard output. It is shown only now: store it at once.`)
      stdout.log(token)
      return 0
    }
    if (command.kind === 'revoke') {
      const { count } = await db.shopApiClient.updateMany({ where: { id: command.id, revokedAt: null }, data: { revokedAt: options.now ?? new Date() } })
      if (count === 1) {
        stdout.log('The credential is revoked.')
        return 0
      }
      const found = await db.shopApiClient.findUnique({ where: { id: command.id }, select: { revokedAt: true } })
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
