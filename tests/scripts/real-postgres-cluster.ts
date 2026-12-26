/**
 * REAL POSTGRESQL CLUSTERS FOR THE INSTALLER REGRESSIONS (o3d-2sm1.5).
 *
 * Extracted from tests/scripts/install-database-endpoint-binding.test.ts in r38, unchanged, so
 * that the credential-preservation regressions bring up their clusters the same way rather than
 * carrying a second copy of the same 120 lines. It is NOT a `.test.ts` file, so the runner's
 * `tests/**\/*.test.ts` glob does not execute it on its own.
 *
 * WHY REAL CLUSTERS. Every finding these files answer is about what a SERVER does — which one a
 * connection lands on, whether a password still authenticates. A fake psql would test whether the
 * author models libpq correctly, which is the thing the findings say was modelled wrongly.
 *
 * The clusters are created by initdb into a throwaway directory, listen on loopback ports nothing
 * else holds, and are stopped and deleted by their callers' finally blocks. Nothing here touches
 * this machine's own cluster: every connection states its socket directory or its host, and its
 * port. These helpers THROW rather than skip when no PostgreSQL server binaries are present — a
 * guard that quietly does nothing on the machine that runs it is the defect this branch keeps
 * shipping, one layer down.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'

/** One shipped shell function, lifted whole, so the tests run the real bytes and not a copy. */
export function shippedFunction(source: string, name: string): string {
  const start = source.indexOf(`\n${name}() {\n`)
  assert.notEqual(start, -1, `precondition: scripts/install.sh must define ${name}()`)
  const end = source.indexOf('\n}\n', start)
  assert.notEqual(end, -1, `precondition: ${name}() must end at a } in column 0`)
  return source.slice(start + 1, end + 3)
}

/**
 * The environment every tool this file starts runs under: a short whitelist, never the caller's whole
 * environment. `BASH_ENV`, `ENV`, `SHELLOPTS`, `PS4`, `LD_PRELOAD` and `NODE_OPTIONS` in the caller's
 * environment would otherwise run code, outside anything the caller meant to isolate, in whichever of
 * these tools starts a shell (pg_ctl and initdb both do).
 */
export function toolEnv(): NodeJS.ProcessEnv {
  const env = {} as Record<string, string>
  for (const name of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR']) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env as unknown as NodeJS.ProcessEnv
}

/** The server binaries, wherever this distribution keeps them. No shell is involved in finding them. */
export function pgBinDir(): string {
  const candidates: string[] = []
  const versions = existsSync('/usr/lib/postgresql')
    ? readdirSync('/usr/lib/postgresql').filter((name) => /^\d+(\.\d+)*$/.test(name))
    : []
  versions.sort((x, y) => x.localeCompare(y, undefined, { numeric: true }))
  const newest = versions[versions.length - 1]
  if (newest !== undefined) candidates.push(join('/usr/lib/postgresql', newest, 'bin'))
  for (const dir of (process.env.PATH ?? '').split(':')) if (dir !== '' && existsSync(join(dir, 'initdb'))) candidates.push(dir)
  for (const dir of candidates) {
    if (existsSync(join(dir, 'initdb')) && existsSync(join(dir, 'pg_ctl'))) return dir
  }
  throw new Error(
    'no PostgreSQL server binaries (initdb, pg_ctl) were found. These tests bring up real clusters ' +
      'on purpose — a fake psql would only test this file\'s model of libpq. Install the postgresql ' +
      'server package (Debian: apt-get install postgresql) and re-run.',
  )
}

/** A loopback port nothing currently holds. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('no port'))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

export interface Cluster {
  readonly name: string
  readonly data: string
  readonly socket: string
  readonly port: number
  psql(args: string[], options?: { host?: string; password?: string; user?: string; database?: string }): string
  stop(): void
}

/** The OS account the tests run as, which is also the cluster's superuser. */
export function currentUser(): string {
  return execFileSync('id', ['-un'], { encoding: 'utf8', env: toolEnv() }).trim()
}

/** An environment with every libpq variable removed, so no test inherits a connection. */
export function cleanLibpqEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(PG|PSQL)/.test(key)) delete env[key]
  return env
}

/**
 * A cluster of our own: its own data directory, its own socket directory, its own port.
 *
 * `listen` is a parameter because one test needs TWO clusters on the SAME port — which is only
 * possible if at most one of them binds TCP. That pair is what makes the identity comparison
 * reachable at all: the port alone cannot tell them apart.
 *
 * `hbaHostLines` is a parameter for the same class of reason (r40, Codex HIGH): the finding is
 * that the installer's password probe is only valid under SOME pg_hba configurations, and the
 * only honest way to test that is to BUILD the other ones. Lines given here are prepended to the
 * generated pg_hba.conf, so they win over the `--auth-host` default below — which is how a
 * `trust` rule on one database and scram on the rest is expressed.
 */
export interface ClusterOptions {
  /**
   * Generate a self-signed certificate and start with `ssl = on` (r41).
   *
   * Debian's packaged cluster ships `ssl = on`, and libpq's default `sslmode=prefer` therefore
   * negotiates TLS on every ordinary install this script performs -- while an `initdb` cluster
   * ships `ssl = off` and never does. A regression suite that only ever runs the second one leaves
   * the transport the real installations use completely unmeasured, and the pg_hba record matched
   * over TLS is a DIFFERENT record from the one matched in the clear wherever `hostssl` and
   * `hostnossl` are both present.
   */
  readonly ssl?: boolean
}

export function startCluster(
  root: string,
  name: string,
  port: number,
  listen: string,
  hbaHostLines: string[] = [],
  options: ClusterOptions = {},
): Cluster {
  const bin = pgBinDir()
  const data = join(root, name, 'data')
  const socket = join(root, name, 'sock')
  mkdirSync(socket, { recursive: true })
  execFileSync(join(bin, 'initdb'), [
    '-D', data,
    '--auth-local=trust',
    '--auth-host=scram-sha-256',
    '-E', 'UTF8',
    '--no-sync',
    '-N',
  ], { stdio: 'pipe', env: toolEnv() })
  if (hbaHostLines.length > 0) {
    const hba = join(data, 'pg_hba.conf')
    // FIRST, because PostgreSQL takes the FIRST matching record and stops. Appending would be a
    // test that silently measures the default.
    writeFileSync(hba, `${hbaHostLines.join('\n')}\n${readFileSync(hba, 'utf8')}`)
  }
  if (options.ssl === true) {
    // The default ssl_cert_file/ssl_key_file are `server.crt`/`server.key` in the data directory,
    // so naming them is enough; the key must be 0600 or the postmaster refuses to start.
    // SUBJECT ALTERNATIVE NAMES, so the certificate can be VERIFIED and not merely negotiated
    // (o3d-2sm1.5 r45). Without them a `verify-full` client -- the application's driver, libpq and
    // this suite's reader alike -- rejects the connection on the hostname even when the chain is
    // trusted, and a test for TLS-only external databases could then only ever exercise the mode
    // that verifies nothing. The certificate is its own CA, so `sslrootcert=server.crt` is a
    // complete trust root for it.
    execFileSync('openssl', [
      'req', '-new', '-x509', '-days', '2', '-nodes',
      '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-keyout', join(data, 'server.key'),
      '-out', join(data, 'server.crt'),
    ], { stdio: 'pipe', env: toolEnv() })
    chmodSync(join(data, 'server.key'), 0o600)
    writeFileSync(join(data, 'postgresql.conf'), `${readFileSync(join(data, 'postgresql.conf'), 'utf8')}\nssl = on\n`)
  }
  return bringUp(root, name, data, socket, port, listen)
}

/**
 * A PHYSICAL CLONE OF A RUNNING CLUSTER, STARTED AS ITS OWN PRIMARY (o3d-secops r29, Codex HIGH 2).
 *
 * `pg_basebackup` is what a restored snapshot, a staging copy and a base-backup standby all begin
 * as, and the finding is about what such a copy INHERITS: measured on PostgreSQL 17 it carries the
 * source's system identifier, its database OIDs and -- when it is started directly rather than
 * promoted out of recovery -- its timeline id, while its ACL holds only what had been replayed by
 * the moment the copy was taken. A test that faked this would be testing its author's model of
 * physical replication, which is exactly the thing the finding says was modelled wrongly.
 *
 * The source must admit a replication connection: pass `['local replication all trust']` to
 * startCluster()'s `hbaHostLines`, because a `local all` rule does NOT match one.
 */
export function cloneCluster(root: string, source: Cluster, name: string, port: number, listen = ''): Cluster {
  const bin = pgBinDir()
  const data = join(root, name, 'data')
  const socket = join(root, name, 'sock')
  mkdirSync(socket, { recursive: true })
  execFileSync(join(bin, 'pg_basebackup'), [
    '-D', data,
    '-h', source.socket,
    '-p', String(source.port),
    '-U', currentUser(),
    '-X', 'stream',
  ], { stdio: 'pipe', env: toolEnv() })
  return bringUp(root, name, data, socket, port, listen)
}

/**
 * EVERY CLUSTER STARTED IN THIS PROCESS IS STOPPED WHEN THE PROCESS ENDS, HOWEVER IT ENDS.
 *
 * A caller's `finally` / `after()` is the normal stop, but it does not run when the runner kills the file with SIGTERM
 * (timeout, cancel, a parent that went away) or when `before()` threw after the cluster was up. A cluster left running
 * holds its RAM-disk directory open for ever: 2026-11-16 found one still serving 45 minutes after its test run ended.
 * So each running cluster is registered here, and an `exit` listener plus SIGTERM / SIGINT / SIGHUP handlers stop what is
 * still registered with `pg_ctl stop -m fast`. The temp-dir sentinel removes the directories afterwards (its sweep runs
 * after every other exit listener). A cluster still registered at exit is also reported and fails the process, so a
 * missing explicit stop is visible rather than silently repaired.
 */
const RUNNING = Symbol.for('ims.test.runningClusters')
type Running = { data: string; stop(): void }
const guardedProcess = (): boolean => (globalThis as unknown as Record<symbol, boolean | undefined>)[Symbol.for('ims.test.sentinel')] === true
const running = (): Set<Running> => {
  // Only a test process (one that loaded tests/temp-dir-sentinel.ts) gets the backstop: a shipped script that merely imports this module must keep its own teardown, exit code and output.
  if (!guardedProcess()) return new Set()
  const holder = globalThis as unknown as Record<symbol, Set<Running> | undefined>
  if (holder[RUNNING] === undefined) {
    holder[RUNNING] = new Set()
    // Returns how many were genuinely still up: a cluster the caller stopped by another route (the rehearsal scripts stop by an identity-checked pg_ctl, not cluster.stop()) has no pid file and is not a leak.
    const stopAll = (): number => {
      const survivors = [...holder[RUNNING]!].filter((cluster) => existsSync(join(cluster.data, 'postmaster.pid')))
      for (const cluster of survivors) cluster.stop()
      holder[RUNNING]!.clear()
      return survivors.length
    }
    process.on('exit', () => {
      const left = stopAll()
      if (left > 0) {
        if (process.exitCode === undefined || process.exitCode === 0) process.exitCode = 1
        process.stderr.write(`cluster leak: ${left} Postgres cluster(s) were still running at exit and have been stopped; the test must stop what it starts (after() / finally).\n`)
      }
    })
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
      const handler = (): void => {
        stopAll()
        process.removeListener(signal, handler)
        process.kill(process.pid, signal)
      }
      process.on(signal, handler)
    }
  }
  return holder[RUNNING]!
}

/**
 * A SIGKILLED RUNNER CANNOT CLEAN UP, SO A SEPARATE PROCESS WATCHES FOR IT.
 *
 * The exit/signal backstop above cannot run when the runner is SIGKILLed (the OOM killer's signal): pg_ctl daemonises the
 * postmaster, so the cluster is re-parented to init and outlives the runner for ever, holding its RAM-disk directory.
 * Nothing in the dying process can fix that, so each cluster gets a tiny detached `sh` watchdog in its own session. It
 * polls once a second and acts on exactly two facts:
 *   - the cluster's own `postmaster.pid` is gone: it was stopped normally, so the watchdog exits and touches nothing;
 *   - the runner that started the cluster is gone (no such pid, or the pid now has a different start time, i.e. it was
 *     reused): `pg_ctl -D <that data directory> -m fast stop`, then removes `<root>/<name>` (data, socket, log) only if the stop succeeded and the postmaster is gone.
 *     Gone includes a zombie (`/proc` state Z): where PID 1 does not reap orphans the stopped postmaster stays in the process
 *     table and `kill -0` keeps succeeding, though it has exited.
 * It only ever names the one data directory this module created, and it checks that directory's own pid file first, so
 * another run's live cluster (whose runner is alive) and any Postgres the tests did not create are never touched. It is
 * started only in a test process (see running()), like the rest of the backstop.
 */
export const WATCHDOG = [
  'runner=$1; stamp=$2; data=$3; pgctl=$4',
  'stamp_of() { sed "s/.*) //" "/proc/$1/stat" 2>/dev/null | cut -d" " -f20; }',
  'while :; do',
  '  [ -f "$data/postmaster.pid" ] || exit 0',
  '  [ "$(stamp_of "$runner")" = "$stamp" ] || break',
  '  sleep 1',
  'done',
  '[ -f "$data/postmaster.pid" ] || exit 0',
  'pid=$(head -n 1 "$data/postmaster.pid" 2>/dev/null)',
  '"$pgctl" -D "$data" -m fast -w -t 60 stop >/dev/null 2>&1 || exit 0',
  '# Remove the directory only after a successful stop AND once the postmaster is demonstrably gone; otherwise leave it.',
  '[ ! -f "$data/postmaster.pid" ] || exit 0',
  'state_of() { sed "s/.*) //" "/proc/$1/stat" 2>/dev/null | cut -d" " -f1; }',
  'gone() { [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null || [ "$(state_of "$pid")" = Z ]; }',
  '# A postmaster removes its pid file just before it ends, and pg_ctl returns on the file: give the process ten seconds.',
  'left=10',
  'until gone; do [ "$left" -gt 0 ] || exit 0; left=$((left - 1)); sleep 1; done',
  '[ "$(basename "$data")" = data ] && rm -rf "$(dirname "$data")"',
  'exit 0',
].join('\n')

function watchRunner(data: string, pgctl: string): void {
  let stamp = ''
  try {
    stamp = readFileSync('/proc/self/stat', 'utf8').replace(/^[\s\S]*\) /, '').split(' ')[19] ?? ''
  } catch {
    return
  }
  if (stamp === '') return
  const child = spawn('/bin/sh', ['-c', WATCHDOG, 'ims-cluster-watchdog', String(process.pid), stamp, data, pgctl], {
    detached: true,
    stdio: 'ignore',
    env: toolEnv(),
  })
  child.unref()
}

/** pg_ctl-start a data directory that already exists, however it came to exist. */
function bringUp(root: string, name: string, data: string, socket: string, port: number, listen: string): Cluster {
  const bin = pgBinDir()
  execFileSync(join(bin, 'pg_ctl'), [
    '-D', data,
    '-l', join(root, name, 'pg.log'),
    '-o', `-p ${port} -k ${socket} -c listen_addresses=${listen}`,
    '-w', 'start',
  ], { stdio: 'pipe', env: toolEnv() })

  const cluster: Cluster = {
    name,
    data,
    socket,
    port,
    psql(args, options = {}) {
      const env = toolEnv()
      if (options.password !== undefined) env.PGPASSWORD = options.password
      return execFileSync('psql', [
        '-X', '-w', '-q', '-tA', '-v', 'ON_ERROR_STOP=1',
        '-h', options.host ?? socket,
        '-p', String(port),
        '-U', options.user ?? currentUser(),
        '-d', options.database ?? 'postgres',
        ...args,
      ], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    },
    stop() {
      registered.delete(handle)
      try {
        execFileSync(join(bin, 'pg_ctl'), ['-D', data, '-m', 'fast', '-w', '-t', '60', 'stop'], { stdio: 'pipe', env: toolEnv(), timeout: 90_000 })
      } catch {
        // A cluster that never came up, or one already gone; the directory removal below is what
        // actually matters and it happens either way.
      }
    },
  }
  const registered = running()
  const handle: Running = { data, stop: () => cluster.stop() }
  registered.add(handle)
  if (guardedProcess()) watchRunner(data, join(bin, 'pg_ctl'))
  return cluster
}
