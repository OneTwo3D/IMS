import assert from 'node:assert/strict'
import { exec, spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Worker } from 'node:worker_threads'

/**
 * tests/no-outbound-network.cjs, PROVEN ABLE TO FIRE (o3d-bhvu rounds 2 and 3).
 *
 * The trap is only worth having if it is loaded and actually refuses: so this asserts it is installed in
 * this very process, that a connection to a routable address is refused with the trap's own error (not a
 * timeout, which a slow network would also produce), that the real connectorFetch pointed at the live
 * Mintsoft host is refused, that loopback still works, and that all three test scripts load it.
 *
 * AND THAT IT REACHES THE THREE PLACES ROUND 2 MISSED (review M-a): a Node child process, a worker
 * thread, and a child that is not Node at all. Those are measured against A REAL LISTENER ON THIS
 * MACHINE'S OWN ROUTABLE ADDRESS — nothing leaves the host, but every one of them is a non-loopback
 * address as far as the trap is concerned, and a connection to it is immediate rather than a timeout. The
 * assertion in each case is TWO-PART: the attempt was refused by name, AND the server counted zero
 * connections. The second half is the property; the first is how we know it was the trap.
 *
 * THE NEGATIVE CONTROL IS PART OF THE PROOF. `a shell that unsets NODE_OPTIONS` connects, and the server
 * counts it. So the rig can see a connection, these tests are not passing because the listener is
 * unreachable — and that residual is stated in the trap's own header rather than left to be discovered.
 */

/** This machine's own non-loopback IPv4, which is a remote address as far as the trap is concerned. */
function routableAddress(): string | null {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return null
}

type Listener = { host: string; port: number; connections: () => number; close: () => Promise<void> }

async function listenOnRoutableAddress(host: string): Promise<Listener> {
  let connections = 0
  const server = net.createServer((socket) => { connections += 1; socket.destroy() })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, () => resolve())
  })
  return {
    host,
    port: (server.address() as net.AddressInfo).port,
    connections: () => connections,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** A child's verdict on one connection attempt, on stdout, whatever the child is. */
function connectProbe(host: string, port: number): string {
  return `const net = require('node:net');`
    + `const s = net.connect({ host: ${JSON.stringify(host)}, port: ${port} });`
    + `s.on('connect', () => { console.log('CONNECTED'); s.destroy(); process.exit(0) });`
    + `s.on('error', (e) => { console.log('REFUSED:' + e.name); process.exit(0) });`
}

function runToCompletion(command: string, args: string[], options: Parameters<typeof spawn>[2] = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
    let out = ''
    child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString() })
    child.stderr?.on('data', (chunk: Buffer) => { out += chunk.toString() })
    child.on('error', reject)
    child.on('close', () => resolve(out.trim()))
  })
}

test('the trap is installed in this test process', () => {
  assert.equal((globalThis as unknown as Record<symbol, unknown>)[Symbol.for('ims.tests.noOutboundNetwork')], true,
    'run through npm run test:unit / test:concurrency / test:db, which --import tests/no-outbound-network.cjs')
})

test('a raw TCP connection to a routable address is refused by the trap, before anything is sent', async () => {
  const error = await new Promise<Error>((resolve) => {
    const socket = net.connect({ host: '192.0.2.10', port: 443 })
    socket.on('connect', () => resolve(new Error('connected — the trap did not fire')))
    socket.on('error', resolve)
  })
  assert.equal(error.name, 'OutboundNetworkBlockedError', error.message)
  assert.match(error.message, /192\.0\.2\.10:443/)
})

test('an IPv4-MAPPED routable address is refused, not read as loopback because of the ::ffff: prefix', async (t) => {
  // The MAPPED mutation — `^::ffff:` instead of `^::ffff:127\.` — survived round 2 because nothing
  // asserted this. `::ffff:127.0.0.1` IS loopback; the mapped form of this machine's own routable
  // address is not, and neither is the bracketed form a URL would carry. Aimed at a REAL listener, so a
  // trap that lets it through connects at once and this fails by name rather than hanging on a
  // black-holed address until the runner gives up.
  const routable = routableAddress()
  if (!routable) return t.skip('this host has no non-loopback IPv4 address to aim at')
  const listener = await listenOnRoutableAddress(routable)
  try {
    for (const host of [`::ffff:${routable}`, `[::ffff:${routable}]`]) {
      const error = await new Promise<Error>((resolve) => {
        const socket = net.connect({ host, port: listener.port })
        socket.on('connect', () => { socket.destroy(); resolve(new Error(`connected to ${host} — the trap did not fire`)) })
        socket.on('error', resolve)
      })
      assert.equal(error.name, 'OutboundNetworkBlockedError', `${host}: ${error.message}`)
    }
    assert.equal(listener.connections(), 0, 'and nothing reached the listener')
  } finally {
    await listener.close()
  }
  // …and the mapped loopback address still passes, so the check above is not simply refusing everything.
  const loopback = await new Promise<string>((resolve) => {
    const socket = net.connect({ host: '::ffff:127.0.0.1', port: 1 })
    socket.on('error', (error: Error) => resolve(error.name === 'OutboundNetworkBlockedError' ? 'blocked' : 'passed the trap'))
    socket.on('connect', () => { socket.destroy(); resolve('passed the trap') })
  })
  assert.equal(loopback, 'passed the trap', '::ffff:127.0.0.1 is loopback and must still be allowed')
})

test('a remote NAME is refused once it resolves, and a caller’s own lookup error still surfaces as itself', async () => {
  const error = await new Promise<Error>((resolve) => {
    const socket = net.connect({ host: 'remote.example.test', port: 443, lookup: (_host, _options, callback) => (callback as (e: null, a: string, f: number) => void)(null, '198.51.100.7', 4) })
    socket.on('connect', () => resolve(new Error('connected — the trap did not fire')))
    socket.on('error', resolve)
  })
  assert.equal(error.name, 'OutboundNetworkBlockedError', error.message)
  assert.match(error.message, /198\.51\.100\.7/)
  const own = await new Promise<Error>((resolve) => {
    const socket = net.connect({ host: 'refused.example.test', port: 443, lookup: (_host, _options, callback) => (callback as (e: Error) => void)(new Error('the caller refused this name itself')) })
    socket.on('error', resolve)
  })
  assert.equal(own.message, 'the caller refused this name itself', 'the caller’s own refusal is not masked by the trap')
  const local = await new Promise<string>((resolve) => {
    const socket = net.connect({ host: 'loopback.example.test', port: 1, lookup: (_host, _options, callback) => (callback as (e: null, a: string, f: number) => void)(null, '127.0.0.1', 4) })
    socket.on('error', (error: Error) => resolve(error.name === 'OutboundNetworkBlockedError' ? 'blocked' : 'passed the trap'))
    socket.on('connect', () => { socket.destroy(); resolve('passed the trap') })
  })
  assert.equal(local, 'passed the trap', 'a name that resolves to loopback is let through (port 1 then refuses the connection itself)')
})

test('localhost is RESOLVED like any other name: a lookup that points it at a routable address is refused', async (t) => {
  // Review L-c: round 2 treated the name `localhost` (and `*.localhost`) as loopback without resolving
  // it, so a caller supplying its own lookup could reach a routable address through that name. The
  // address is what the socket uses, so the address is what is checked.
  const routable = routableAddress()
  if (!routable) return t.skip('this host has no non-loopback IPv4 address to aim at')
  const listener = await listenOnRoutableAddress(routable)
  try {
    for (const host of ['localhost', 'api.localhost']) {
      const error = await new Promise<Error>((resolve) => {
        const socket = net.connect({
          host,
          port: listener.port,
          lookup: (_host, _options, callback) => (callback as (e: null, a: string, f: number) => void)(null, routable, 4),
        })
        socket.on('connect', () => resolve(new Error(`connected through ${host} — the trap did not fire`)))
        socket.on('error', resolve)
      })
      assert.equal(error.name, 'OutboundNetworkBlockedError', `${host}: ${error.message}`)
      assert.match(error.message, new RegExp(routable.replace(/\./g, '\\.')))
    }
    assert.equal(listener.connections(), 0, 'and nothing reached the listener')
  } finally {
    await listener.close()
  }
})

test('an http request to a remote host is refused by the trap', async () => {
  const error = await new Promise<Error>((resolve) => {
    const req = httpRequest({ host: '192.0.2.11', port: 80, path: '/' }, () => resolve(new Error('got a response')))
    req.on('error', resolve)
    req.end()
  })
  assert.equal(error.name, 'OutboundNetworkBlockedError', error.message)
})

test('connectorFetch against the LIVE Mintsoft host is refused by the trap, not sent', async () => {
  const { connectorFetch } = await import('@/lib/security/connector-fetch')
  await assert.rejects(
    // The live Mintsoft host, resolved through connectorFetch's own injectable lookup to a public address
    // (TEST-NET-3), so the proof needs no DNS: connectorFetch's SSRF check passes it, the trap refuses it.
    connectorFetch('https://api.mintsoft.co.uk/api/Warehouse', { method: 'GET' }, {
      connectorName: 'Mintsoft',
      lookup: async () => [{ address: '203.0.113.20', family: 4 }],
    }),
    (error: unknown) => error instanceof Error && /Blocked outbound network connection|OutboundNetworkBlocked/.test(`${error.name} ${error.message} ${String((error as { cause?: unknown }).cause ?? '')}`),
  )
})

test('loopback connections still work, so local test servers and the scratch database are unaffected', async () => {
  const server = createServer((_request, response) => { response.end('ok') })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address() as net.AddressInfo).port
    const body = await new Promise<string>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/' }, (response) => {
        let text = ''
        response.on('data', (chunk) => { text += chunk })
        response.on('end', () => resolve(text))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(body, 'ok')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('THE RIG IS NOT VACUOUS: a shell that unsets NODE_OPTIONS reaches the listener, and it is counted', async (t) => {
  // Every test below asserts "the server saw nothing". That assertion is worth exactly as much as the
  // listener's ability to see something, so this is the control: the same address, the same probe, the
  // same machine, with the one mechanism the trap relies on for children removed from the environment by
  // a shell. It connects. It is also the honest residual, stated in the trap's header: a non-Node child
  // can rebuild the environment, and nothing in-process can stop it.
  const routable = routableAddress()
  if (!routable) return t.skip('this host has no non-loopback IPv4 address to aim at')
  const listener = await listenOnRoutableAddress(routable)
  try {
    const probe = connectProbe(routable, listener.port)
    const output = await runToCompletion('bash', ['-c', `unset NODE_OPTIONS; exec "$NODE_BINARY" -e "$PROBE"`], {
      env: { ...process.env, NODE_BINARY: process.execPath, PROBE: probe },
    })
    assert.equal(output, 'CONNECTED', `the control must actually connect, or nothing below measures anything: ${output}`)
    assert.equal(listener.connections(), 1, 'and the listener must have counted it')
  } finally {
    await listener.close()
  }
})

test('a NODE CHILD PROCESS inherits the trap and cannot reach the listener (review M-a)', async (t) => {
  const routable = routableAddress()
  if (!routable) return t.skip('this host has no non-loopback IPv4 address to aim at')
  const listener = await listenOnRoutableAddress(routable)
  try {
    const probe = connectProbe(routable, listener.port)
    // 1. The ordinary case: the child inherits this process's environment, which carries the trap.
    const inherited = await runToCompletion(process.execPath, ['-e', probe])
    assert.equal(inherited, 'REFUSED:OutboundNetworkBlockedError', `an inherited-environment child: ${inherited}`)
    // 2. A REPLACEMENT environment, which is how several harnesses here launch children, and a CLEARED
    //    NODE_OPTIONS, which is how four of them launch guard scripts. Neither can lose the trap: it is
    //    put back at the spawn boundary.
    const replaced = await runToCompletion(process.execPath, ['-e', probe], { env: { PATH: process.env.PATH ?? '' } as unknown as NodeJS.ProcessEnv })
    assert.equal(replaced, 'REFUSED:OutboundNetworkBlockedError', `a replacement-environment child: ${replaced}`)
    const cleared = await runToCompletion(process.execPath, ['-e', probe], { env: { ...process.env, NODE_OPTIONS: '' } })
    assert.equal(cleared, 'REFUSED:OutboundNetworkBlockedError', `a child with NODE_OPTIONS cleared: ${cleared}`)
    assert.equal(listener.connections(), 0, 'and no child reached the listener')
  } finally {
    await listener.close()
  }
})

test('a WORKER THREAD gets the trap through execArgv and cannot reach the listener (review M-a)', async (t) => {
  const routable = routableAddress()
  if (!routable) return t.skip('this host has no non-loopback IPv4 address to aim at')
  const listener = await listenOnRoutableAddress(routable)
  try {
    // A worker is a fresh realm with its own `net`, and `--import`/NODE_OPTIONS do not install anything
    // in it (measured on Node 22.23) — `--require` in its execArgv does, which is why the trap is CJS.
    // FIRST, that the constructor THIS FILE was handed is the guarded one: `tsx` transpiles these tests to
    // CommonJS, so `Worker` here is the patched module property. A true-ESM `.mjs` under `tsx` gets the
    // builtin's ESM-facade snapshot instead, which `tsx` creates for its own hook thread before any
    // preload runs — that residual is stated in the trap's header and in docs/development.md.
    assert.equal((Worker as unknown as { imsOutboundNetworkTrap?: boolean }).imsOutboundNetworkTrap, true,
      'the Worker constructor this test file sees is not the trap\u2019s — the patch did not reach it')
    const worker = new Worker(
      `const { parentPort } = require('node:worker_threads');`
      + `const installed = !!globalThis[Symbol.for('ims.tests.noOutboundNetwork')];`
      + `const net = require('node:net');`
      + `const s = net.connect({ host: ${JSON.stringify(routable)}, port: ${listener.port} });`
      + `s.on('connect', () => { parentPort.postMessage('installed=' + installed + ' CONNECTED'); s.destroy() });`
      + `s.on('error', (e) => parentPort.postMessage('installed=' + installed + ' REFUSED:' + e.name));`,
      { eval: true },
    )
    const verdict = await new Promise<string>((resolve, reject) => {
      const giveUp = setTimeout(() => reject(new Error('the worker reported neither a connection nor a refusal within 20s')), 20_000)
      giveUp.unref()
      const settle = (outcome: string | Error) => {
        clearTimeout(giveUp)
        if (outcome instanceof Error) reject(outcome)
        else resolve(outcome)
      }
      worker.once('message', settle)
      worker.once('error', settle)
      worker.once('exit', (code: number) => settle(new Error(`the worker exited (${code}) without reporting anything`)))
    }).finally(() => worker.terminate())
    assert.equal(verdict, 'installed=true REFUSED:OutboundNetworkBlockedError', verdict)
    assert.equal(listener.connections(), 0, 'and the worker reached nothing')
  } finally {
    await listener.close()
  }
})

test('a child that is NOT Node and exists to move bytes is refused at the spawn boundary (review M-a)', async (t) => {
  const routable = routableAddress()
  if (!routable) return t.skip('this host has no non-loopback IPv4 address to aim at')
  const listener = await listenOnRoutableAddress(routable)
  const url = `http://${routable}:${listener.port}/`
  try {
    // Nothing can be installed inside a binary that is not Node, so the refusal is the spawn itself —
    // before the process exists, which is why it does not matter whether curl is installed here.
    //
    // THE ARGUMENTS ARE CHOSEN SO THAT A TRAP WHICH FAILED TO REFUSE FAILS THIS TEST FAST, AND REACHES
    // NOTHING. Measured the hard way: with the refusal mutated out, `wget -q <url>` retries a destroyed
    // connection twenty times INSIDE spawnSync, which blocks the event loop and turns a clean assertion
    // failure into a whole-file timeout — and `git fetch origin` would have gone to the real remote. So
    // each tool is given its own one-shot timeout, and git a local path that is not a repository.
    assert.throws(() => spawnSync('curl', ['-s', '--max-time', '2', url]), (error: unknown) => (error as Error).name === 'OutboundNetworkBlockedError')
    assert.throws(() => spawnSync('/usr/bin/wget', ['-q', '--tries=1', '--timeout=2', url]), (error: unknown) => (error as Error).name === 'OutboundNetworkBlockedError')
    assert.throws(() => spawn('nc', ['-w', '2', routable, String(listener.port)]), (error: unknown) => (error as Error).name === 'OutboundNetworkBlockedError')
    assert.throws(() => exec(`curl -s --max-time 2 ${url} | cat`), (error: unknown) => (error as Error).name === 'OutboundNetworkBlockedError')
    // git is local in this suite (`ls-files`, `rev-parse`) — its remote subcommands are not.
    assert.throws(() => spawnSync('git', ['fetch', '/nonexistent-remote-for-a-test']), (error: unknown) => (error as Error).name === 'OutboundNetworkBlockedError')
    assert.equal(spawnSync('git', ['rev-parse', '--git-dir'], { encoding: 'utf8' }).status, 0,
      'and an ordinary local git command still runs, so this is a denylist and not a ban on git')
    assert.equal(listener.connections(), 0, 'nothing reached the listener')
  } finally {
    await listener.close()
  }
})

test('all three test scripts load the trap', () => {
  const root = process.cwd()
  const scripts = (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
  assert.match(scripts['test:unit'] ?? '', /--import\s+\.\/tests\/no-outbound-network\.cjs/, 'test:unit must --import the trap')
  // test:db and test:concurrency are the census wrapper, which owns the runner arguments (scripts/run-db-tier.mjs).
  assert.equal(scripts['test:db'], 'node scripts/run-db-tier.mjs', 'test:db runs the wrapper')
  assert.equal(scripts['test:concurrency'], 'node scripts/run-db-tier.mjs concurrency', 'test:concurrency runs the wrapper')
  const wrapper = readFileSync(path.join(root, 'scripts', 'run-db-tier.mjs'), 'utf8')
  // Both tiers' import lists name the trap, and every tier's argument list is built from them.
  assert.equal((wrapper.match(/imports: \['\.\/tests\/no-outbound-network\.cjs'/g) ?? []).length, 2, 'each tier (db, concurrency) must --import the trap')
  assert.match(wrapper, /tier\.imports\.flatMap\(\(file\) => \['--import', file\]\)/, 'the wrapper must pass each tier import as --import')
})

// ---------------------------------------------------------------------------
// o3d-bhvu ROUND 10 — THE DECLARED DATABASE ENDPOINT IS PERMITTED, AND NOTHING ELSE IS.
//
// Round 9 wired this trap into `test:db` and `test:concurrency`, which had not loaded it before. Locally
// DATABASE_URL is loopback so every DB-backed test passed; in CI the postgres service container is reached
// at its Docker BRIDGE address (172.18.0.2), and the trap admitted only loopback — so eight o3d-bnp6
// tests, two o3d-11rf tests and a payment-write-lock concurrency test died with OutboundNetworkBlockedError
// raised inside pg-pool, on two jobs that are green on development.
//
// EVERY ASSERTION BELOW RUNS IN A CHILD PROCESS WITH A REPLACEMENT ENVIRONMENT, because the exemption is
// parsed at trap load: the configured URL is the independent variable, so it has to be set before the trap
// exists. The parent's child_process wrapper puts `--require <trap>` into that replacement environment, so
// each child really is trapped — asserted, not assumed, by the refusals in cases B and D.
//
// THE MATRIX IS TWO PAIRS THAT DIFFER IN EXACTLY ONE THING:
//   B vs C: the same probe target, allowed only when the URL names it  -> the exemption is DERIVED.
//   A vs D: the same probe target, allowed only when a URL is declared -> absent URL permits NOTHING.
// NOTHING IS AIMED AT A VENDOR. Both endpoints are listeners this test starts on this machine's own
// routable address; the "not the database" one is simply a second port on it.
// ---------------------------------------------------------------------------

const trapModule = createRequire(__filename)('./no-outbound-network.cjs') as {
  databaseEndpointsFrom: (env: Record<string, string | undefined>) => Set<string>
  declaredDatabaseEndpoints: Set<string>
  databaseUrlEnvKeys: string[]
}

/** A child that is trapped, given exactly this database configuration and nothing else. */
function probeWithDatabaseEnv(env: Record<string, string>, host: string, port: number): Promise<string> {
  return runToCompletion(process.execPath, ['-e', connectProbe(host, port)], {
    // A REPLACEMENT environment, not the parent's: the declared URL is the independent variable, so the
    // child must not inherit this run's DATABASE_URL. `NODE_ENV` is carried because this project's
    // ProcessEnv type requires it; it has no bearing on the trap.
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', NODE_ENV: process.env.NODE_ENV ?? 'test', ...env },
  })
}

test('o3d-bhvu r10: the permitted endpoint is DERIVED from the declared URL — change the host, the permission moves', () => {
  const { databaseEndpointsFrom, declaredDatabaseEndpoints, databaseUrlEnvKeys } = trapModule

  // DERIVATION, not a hardcoded range: the same shape of URL at three different hosts yields three
  // different permissions, and each permits only its own.
  const hosts = ['172.18.0.2', '10.44.0.7', 'db.internal.example']
  let derived = 0
  for (const host of hosts) {
    const endpoints = databaseEndpointsFrom({ DATABASE_URL: `postgresql://u:p@${host}:5432/ims_ci?schema=public` })
    assert.deepEqual([...endpoints], [`${host}|5432`], `${host}: exactly its own endpoint is permitted`)
    for (const other of hosts.filter((candidate) => candidate !== host)) {
      assert.equal(endpoints.has(`${other}|5432`), false, `${host}: must NOT permit ${other}`)
    }
    derived += 1
  }
  assert.equal(derived, hosts.length, 'every host was exercised')

  // THE PORT IS PART OF IT. `!isLoopback && port === 5432` would have been a heuristic; this is not.
  const onOddPort = databaseEndpointsFrom({ DATABASE_URL: 'postgresql://u:p@172.18.0.2:6543/ims' })
  assert.deepEqual([...onOddPort], ['172.18.0.2|6543'])
  assert.equal(onOddPort.has('172.18.0.2|5432'), false, 'a different port on the same declared host is NOT permitted')

  // ABSENT URL PERMITS NOTHING — the failure mode that would delete the trap rather than exempt one host.
  assert.deepEqual([...databaseEndpointsFrom({})], [], 'no configuration permits no host')
  assert.deepEqual([...databaseEndpointsFrom({ DATABASE_URL: '' })], [], 'a blank URL permits no host')
  assert.deepEqual([...databaseEndpointsFrom({ DATABASE_URL: 'not a url' })], [], 'an unparseable URL permits no host')
  assert.deepEqual([...databaseEndpointsFrom({ DATABASE_URL: 'https://api.example.com/v1' })], [],
    'a NON-postgres URL in DATABASE_URL permits no host')
  assert.deepEqual([...databaseEndpointsFrom({ DATABASE_URL: 'postgresql:///ims?host=/var/run/postgresql' })], [],
    'a Unix-socket route names no TCP host, and needs none')

  // THE CONCURRENCY TIER'S VARIABLE IS COVERED: CI re-points DATABASE_SESSION_LOCK_URL at the bridge
  // address while DATABASE_URL stays on the published loopback port, so omitting this key would have left
  // test:concurrency broken while test:db looked fixed.
  assert.ok(databaseUrlEnvKeys.includes('DATABASE_SESSION_LOCK_URL'), 'the session-lock pool URL is declared')
  assert.ok(databaseUrlEnvKeys.includes('UNIX_SOCKET_DATABASE_URL'), 'the Unix-socket route is declared')
  assert.deepEqual(
    [...databaseEndpointsFrom({
      DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/ims_ci',
      DATABASE_SESSION_LOCK_URL: 'postgresql://u:p@172.18.0.2:5432/ims_ci',
    })].sort(),
    ['127.0.0.1|5432', '172.18.0.2|5432'],
    'exactly the CI concurrency job’s two declared endpoints',
  )

  // AND THE FUNCTION IS THE ONE THIS PROCESS USED, not a helper nothing reads.
  assert.deepEqual([...declaredDatabaseEndpoints].sort(), [...databaseEndpointsFrom(process.env)].sort(),
    'what the trap parsed at load is what this function returns for this environment')
})

test('o3d-bhvu r10: a non-loopback endpoint that is NOT the declared database is still refused; the declared one is not', async (t) => {
  const address = routableAddress()
  if (!address) {
    t.skip('no non-loopback IPv4 on this machine, so there is no address to distinguish')
    return
  }
  // TWO listeners on this machine's own routable address. One is "the database", one is simply another
  // port — nothing here is a vendor, and nothing leaves the host.
  const database = await listenOnRoutableAddress(address)
  const notTheDatabase = await listenOnRoutableAddress(address)
  t.after(async () => { await database.close(); await notTheDatabase.close() })

  const declared = { DATABASE_URL: `postgresql://u:p@${address}:${database.port}/ims_ci?schema=public` }
  const declaredOther = { DATABASE_URL: `postgresql://u:p@${address}:${notTheDatabase.port}/ims_ci?schema=public` }

  // A — the declared database is REACHED even though it is not loopback. This is the CI failure, fixed.
  const a = await probeWithDatabaseEnv(declared, address, database.port)
  // B — the same trapped child, the same configuration, a DIFFERENT port on the SAME host: refused.
  const b = await probeWithDatabaseEnv(declared, address, notTheDatabase.port)
  // C — B's exact probe target, with the configuration moved to name it: now reached. B vs C differ in
  // ONE thing, the declared URL, which is what makes this a derivation and not a hole.
  const c = await probeWithDatabaseEnv(declaredOther, address, notTheDatabase.port)
  // D — A's exact probe target with NO database declared at all: refused. Absent URL permits nothing.
  const d = await probeWithDatabaseEnv({}, address, database.port)

  assert.deepEqual(
    { a, b, c, d },
    {
      a: 'CONNECTED',
      b: 'REFUSED:OutboundNetworkBlockedError',
      c: 'CONNECTED',
      d: 'REFUSED:OutboundNetworkBlockedError',
    },
    'declared endpoint reached; anything else on the same routable host refused; permission follows the URL',
  )

  // THE SERVERS' OWN COUNTS, because a verdict on stdout is the child's word and this is the property.
  // A reached `database` and D did not: 1. C reached `notTheDatabase` and B did not: 1.
  assert.equal(database.connections(), 1, `the declared database was connected to exactly once (A, not D), saw ${database.connections()}`)
  assert.equal(notTheDatabase.connections(), 1, `the other port was connected to exactly once (C, not B), saw ${notTheDatabase.connections()}`)

  // NON-VACUITY: the refusals above are the trap's, and B and D prove a trapped child can still refuse —
  // so A and C are not passing because the trap failed to install in the child.
  assert.match(b, /OutboundNetworkBlockedError/, 'B was refused BY THE TRAP, so the child really was trapped')
  assert.match(d, /OutboundNetworkBlockedError/, 'D was refused BY THE TRAP, so the child really was trapped')

  // E — POSTGRES' OWN PORT ON A ROUTABLE HOST THE URL DOES NOT NAME.
  //
  // THIS CASE EXISTS BECAUSE ITS MUTATION SURVIVED. A/B/C/D all use EPHEMERAL listener ports, so a
  // `!isLoopback(host) && port === 5432` heuristic — the exact wrong shape this exemption was written to
  // avoid — changed nothing any of them observe, and the mutation that introduces it came back GREEN.
  // Disclosed rather than quietly removed: the fix is this assertion.
  //
  // NO LISTENER IS NEEDED, and that is the discriminator. The trap refuses BEFORE connecting, so a
  // correct trap answers with its OWN error name; a trap that permitted this would reach a port with
  // nothing on it and answer ECONNREFUSED under a different name. So the assertion is on the NAME, not
  // merely on "it did not connect" — which is what makes it able to tell the two apart.
  const postgresPortElsewhere = await probeWithDatabaseEnv(declared, address, 5432)
  assert.equal(postgresPortElsewhere, 'REFUSED:OutboundNetworkBlockedError',
    `${address}:5432 is not the declared endpoint, so the trap — not a missing listener — must refuse it; `
    + `a port-5432 heuristic would give a different error name here. Saw: ${postgresPortElsewhere}`)
})
