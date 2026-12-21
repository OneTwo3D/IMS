/**
 * THE ENTRYPOINT-SIDE CENSUS OF DB_FENCE_IDENTITY_ARGS.
 *
 * The sink census in install-root-safe-writes.test.ts covers the names the shared fence library
 * declares and classifies as reports. DB_FENCE_IDENTITY_ARGS is outside it by construction: it is
 * declared in the three entrypoints, not the library, and it cannot be `readonly` because it is
 * rebuilt per run from DATABASE_URL. Yet it REACHES EXECUTION: it is argv to the fence helper and
 * it is baked, quoted, into the root-owned release and refence wrappers.
 *
 * DECISION. The r3 remedies do not apply (it cannot be readonly, and it has consumers in four
 * files, so function-local does not fit), so the value is confined by CLOSING ITS WRITERS AND ITS
 * READERS to named, enumerated sites, each one asserted here:
 *
 *   1. WRITERS. The only assignments are the ones in WRITERS below: an empty clear, the one
 *      four-element build (`--app-host`, `--app-port`, `--app-user`, `--app-database`, in that
 *      order, each from a named parsed variable), and the save/restore pair that borrows it. A new
 *      assignment, a different element, a `printf -v`, `read -a`, nameref or `eval` all fail.
 *   2. READERS. Every expansion is a quoted `"${NAME[@]:-}"` argument to one of the trusted fence
 *      helpers in SINK_HEADS, or a length test. An expansion anywhere else fails.
 *   3. ELEMENTS. The values come out of resolve_db_identity() in deploy.sh and update.sh (measured
 *      below against hostile URLs), the validated recovery record in update.sh, or the installer's
 *      own DB_* values. Every element is ONE argv word behind a fixed `--app-*=` prefix, so a value
 *      can never become an option, and the wrapper writer bakes each with `printf '%q'`.
 *   4. FILES. No other file under scripts/ names it.
 *
 * Each rule is proved able to go red by appending the offending line to the shipped text.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { shellFunction } from './shell-symbol.ts'

const REPO = process.cwd()
const NAME = 'DB_FENCE_IDENTITY_ARGS'
const ENTRYPOINTS = ['scripts/install.sh', 'scripts/deploy.sh', 'scripts/update.sh'] as const
const FENCE_LIBRARY = 'scripts/lib/db-fence-protected.sh'
const CENSUSED = [...ENTRYPOINTS, FENCE_LIBRARY] as const

/** The only commands that may receive the value as argv. Each is a fence helper that either runs
 *  the root-owned helper with it or bakes it, quoted, into the root-owned wrappers. */
const SINK_HEADS = [
  'db_fence_publish_operator_wrappers',
  'db_fence_migration_bind',
  'db_fence_migration_witnessed',
  'db_fence_migration_pinned',
  'db_fence_raise',
  'db_fence_exec_root',
  'db_fence_helper',
] as const

/** The exact writes, per file: `<form>@<function or <script>>`, sorted. A write that is not here
 *  is a new writer, and the question it raises is the one this file exists to ask. */
const WRITERS: Record<string, readonly string[]> = {
  'scripts/install.sh': [
    'build[DB_HOST,DB_PORT,DB_USER,DB_NAME]@<script>',
    'empty@<script>',
  ],
  'scripts/deploy.sh': [
    'build[host,port,user,database]@resolve_db_identity',
    'empty@<script>',
    'empty@env_file_identity_unchanged',
    'empty@resolve_db_identity',
    'restore@env_file_identity_unchanged',
  ],
  'scripts/update.sh': [
    'build[host,port,user,database]@adopt_identity_from_recovery_record',
    'build[host,port,user,database]@resolve_db_identity',
    'empty@<script>',
    'empty@env_file_identity_unchanged',
    'empty@resolve_db_identity',
    'restore@env_file_identity_unchanged',
  ],
  [FENCE_LIBRARY]: [],
}

const ELEMENT_FORMS = [
  /^"--app-host=\$\{(\w+)\}"$/,
  /^"--app-port=\$\{(\w+)\}"$/,
  /^"--app-user=\$\{(\w+)\}"$/,
  /^"--app-database=\$\{(\w+)\}"$/,
]

const REWRITERS = /\beval\b|printf\s+-v\b|\bread\s+(?:-\w+\s+)*-\w*a|\bdeclare\s+-\w*n\b|\blocal\s+-\w*n\b|\bmapfile\b|\breadarray\b|\bunset\b/

type Logical = { text: string, line: number }

/** Physical lines joined across a trailing backslash; full-line comments dropped. */
function logicalLines(source: string): Logical[] {
  const physical = source.split('\n')
  const out: Logical[] = []
  for (let i = 0; i < physical.length; i += 1) {
    if (physical[i].trimStart().startsWith('#')) continue
    let text = physical[i]
    const line = i + 1
    while (text.endsWith('\\') && i + 1 < physical.length) {
      i += 1
      text = `${text.slice(0, -1)} ${physical[i].trim()}`
    }
    out.push({ text, line })
  }
  return out
}

/** The function each physical line sits in, by the repository's column-0 `name() {` / `}` rule. */
function enclosingFunctions(source: string): (string | undefined)[] {
  let current: string | undefined
  return source.split('\n').map((line) => {
    const open = /^([A-Za-z_][A-Za-z0-9_]*)\(\) \{$/.exec(line)
    if (open) current = open[1]
    const here = current
    if (line === '}') current = undefined
    return here
  })
}

/** Everything this census finds wrong with one file's use of the name, plus the writes it saw. */
function findings(file: string, source: string): { writes: string[], complaints: string[] } {
  const writes: string[] = []
  const complaints: string[] = []
  const functions = enclosingFunctions(source)
  const lines = logicalLines(source)
  const sinks = new RegExp(`(?:^|[\\s(\`"'=;|&])(${SINK_HEADS.join('|')})(?=\\s)`)

  for (let i = 0; i < lines.length; i += 1) {
    const { text, line } = lines[i]
    if (!text.includes(NAME)) continue
    const where = `${file}:${line}`
    const fn = functions[line - 1] ?? '<script>'
    const trimmed = text.trim()

    if (REWRITERS.test(text)) { complaints.push(`${where}: ${NAME} on a line that can rewrite it indirectly: ${trimmed}`); continue }

    if (trimmed === `${NAME}=()`) { writes.push(`empty@${fn}`); continue }
    if (trimmed === `${NAME}=(`) {
      const elements: string[] = []
      let j = i + 1
      while (j < lines.length && lines[j].text.trim() !== ')') { elements.push(lines[j].text.trim()); j += 1 }
      const variables = elements.map((element, k) => ELEMENT_FORMS[k]?.exec(element)?.[1])
      if (elements.length !== 4 || variables.some((v) => v === undefined)) {
        complaints.push(`${where}: ${NAME} is built from something other than the four --app-host/port/user/database elements, in that order: ${elements.join(' ')}`)
      } else {
        writes.push(`build[${variables.join(',')}]@${fn}`)
      }
      i = j
      continue
    }
    if (/^if \[\[ "\$\{#NAME\[@\]\}" -gt 0 \]\]; then saved_args=\("\$\{NAME\[@\]\}"\); fi$/.test(trimmed.replaceAll(NAME, 'NAME'))) continue
    if (/^if \[\[ "\$\{#saved_args\[@\]\}" -gt 0 \]\]; then NAME=\("\$\{saved_args\[@\]\}"\); fi$/.test(trimmed.replaceAll(NAME, 'NAME'))) { writes.push(`restore@${fn}`); continue }
    if (/^\[\[ "\$\{#NAME\[@\]\}" -eq 4 \]\] && return 0$/.test(trimmed.replaceAll(NAME, 'NAME'))) continue

    // A READER: every expansion on the line must be a quoted argument that follows a fence helper.
    const expansion = `"\${${NAME}[@]:-}"`
    const at = text.indexOf(expansion)
    if (at !== -1 && text.split(NAME).length === 2) {
      if (sinks.test(text.slice(0, at))) continue
      complaints.push(`${where}: ${NAME} is expanded as argv to something that is not a fence helper (${SINK_HEADS.join(', ')}): ${trimmed}`)
      continue
    }
    complaints.push(`${where}: ${NAME} is used in a form this census does not know: ${trimmed}`)
  }
  return { writes: writes.sort(), complaints }
}

const SOURCES = new Map<string, string>(CENSUSED.map((file) => [file, readFileSync(join(REPO, file), 'utf8')] as const))

test('DB_FENCE_IDENTITY_ARGS: every write and every read in the entrypoints and the library is a known site', () => {
  for (const file of CENSUSED) {
    const { writes, complaints } = findings(file, SOURCES.get(file)!)
    assert.deepEqual(complaints, [], complaints.join('\n'))
    assert.deepEqual(writes, WRITERS[file],
      `${file}: the writers of ${NAME} changed. A new assignment must be argued for: is it built from the parsed URL (or the validated recovery record), `
      + 'in the four fixed elements? Then add it to WRITERS with that reason. If not, it does not belong.')
  }
  // THE WALK REACHED THE SINKS, as a number: a census that matched nothing would pass vacuously.
  for (const file of ENTRYPOINTS) {
    const reads = (SOURCES.get(file)!.match(/"\$\{DB_FENCE_IDENTITY_ARGS\[@\]:-\}"/g) ?? []).length
    assert.ok(reads >= 10, `${file}: expected at least ten sink expansions, saw ${reads}`)
  }
  assert.equal((SOURCES.get(FENCE_LIBRARY)!.match(/"\$\{DB_FENCE_IDENTITY_ARGS\[@\]:-\}"/g) ?? []).length, 1)
})

test('DB_FENCE_IDENTITY_ARGS: no other file under scripts/ names it', () => {
  const listed = spawnSync('git', ['ls-files', 'scripts'], { cwd: REPO, encoding: 'utf8' })
  assert.equal(listed.status, 0, listed.stderr)
  const files = listed.stdout.split('\n').filter(Boolean)
  assert.ok(files.length > 20, 'the tree walk must reach the scripts')
  const named = files.filter((file) => readFileSync(join(REPO, file), 'utf8').includes(NAME))
  assert.deepEqual(named.sort(), [...CENSUSED].sort(),
    `${NAME} appeared in a file this census does not read, so a writer or a sink could be there`)
})

test('DB_FENCE_IDENTITY_ARGS: the census goes red on a new writer or a new sink', () => {
  const mutations: Array<{ file: string, add: string, what: string }> = [
    { file: 'scripts/deploy.sh', add: `${NAME}=("--app-host=\${1}")`, what: 'a one-line assignment' },
    { file: 'scripts/deploy.sh', add: `${NAME}+=("--x")`, what: 'an append' },
    { file: 'scripts/update.sh', add: `printf -v ${NAME} '%s' x`, what: 'printf -v' },
    { file: 'scripts/update.sh', add: `eval "\${1}" ${NAME}`, what: 'eval' },
    { file: 'scripts/install.sh', add: `node "\${HELPER}" "\${${NAME}[@]:-}"`, what: 'a non-fence consumer' },
    { file: 'scripts/install.sh', add: `echo "\${${NAME}[*]}"`, what: 'an unquoted-form read' },
    { file: 'scripts/deploy.sh', add: `rogue() {\n  ${NAME}=()\n}`, what: 'a clear in a new function' },
    { file: 'scripts/deploy.sh', add: `rogue() {\n  ${NAME}=(\n    "--app-host=\${host}"\n    "--app-user=\${user}"\n    "--app-port=\${port}"\n    "--app-database=\${database}"\n  )\n}`, what: 'a build with reordered elements' },
    { file: FENCE_LIBRARY, add: `${NAME}=()`, what: 'the library starting to write it' },
  ]
  for (const { file, add, what } of mutations) {
    const { writes, complaints } = findings(file, `${SOURCES.get(file)!}\n${add}\n`)
    const moved = complaints.length > 0 || JSON.stringify(writes) !== JSON.stringify(WRITERS[file])
    assert.ok(moved, `${what} added to ${file} was not noticed`)
  }
  // And a new call of an EXISTING trusted helper is, by design, still a sink the census accepts.
  const accepted = findings('scripts/deploy.sh', `${SOURCES.get('scripts/deploy.sh')!}\ndb_fence_raise s st "\${${NAME}[@]:-}"\n`)
  assert.deepEqual(accepted.complaints, [])
})

test('DB_FENCE_IDENTITY_ARGS: the wrapper writer bakes every element quoted', () => {
  const body = shellFunction(SOURCES.get(FENCE_LIBRARY)!, 'db_fence_publish_operator_wrappers', FENCE_LIBRARY)
  assert.ok(body.includes('identity+=" $(printf \'%q\' "${arg}")"'),
    'each identity element must be baked with printf %q, so a value is one word in the root-owned script')
})

/** Hostile and ordinary URLs: either refused with the args empty, or exactly four fixed-prefix words. */
const URLS = [
  'postgresql://app:pw@db.internal:5432/ims',
  'postgres://app:p%40ss@db:5432/ims',
  'postgresql://app:pw@[::1]:5432/ims',
  'postgresql://app:p@ss@db:5432/ims',
  'postgresql://app:pw@db:5432/ims?sslmode=require',
  'postgresql://app:pw@db:5432/ims?host=other',
  'postgresql://app:pw@db:5432/ims?ho%73t=other',
  'postgresql://app:pw@db:5432/ims db2',
  'postgresql://app:pw@db:5432/ims\nx',
  'postgresql://ap p:pw@db:5432/ims',
  'postgresql://app:pw@db;touch /x:5432/ims',
  'postgresql://app:pw@db:5432/$(touch x)',
  'postgresql://-oFoo:pw@db:5432/ims',
  'postgresql://app:pw@db:5432/--app-host=evil',
  'postgresql://app:pw@db:99999999/ims',
  'postgresql://app:pw@db:5432/a/b',
  'postgresql://app:pw@db/ims',
  'postgresql://app@:5432/ims',
  'mysql://app:pw@db:5432/ims',
  '',
]

for (const file of ['scripts/deploy.sh', 'scripts/update.sh'] as const) {
  test(`${file}: resolve_db_identity() yields refusal or exactly four fixed-prefix words, whatever DATABASE_URL says`, () => {
    const fn = shellFunction(SOURCES.get(file)!, 'resolve_db_identity', file)
    let accepted = 0
    for (const url of URLS) {
      const script = [
        'set -uo pipefail',
        'DB_IDENTITY_HOST=""; DB_IDENTITY_PORT=""; DB_IDENTITY_USER=""; DB_IDENTITY_DATABASE=""; DB_IDENTITY_REASON=""; DB_FENCE_IDENTITY_ARGS=()',
        fn,
        'if resolve_db_identity "$1"; then printf "OK\\0"; else printf "REFUSE\\0"; fi',
        'printf "%s\\0" "${DB_FENCE_IDENTITY_ARGS[@]:-}"',
      ].join('\n')
      const run = spawnSync('bash', ['-c', script, 'bash', url], { encoding: 'utf8' })
      assert.equal(run.status, 0, `${file}: ${JSON.stringify(url)}: ${run.stderr}`)
      const [verdict, ...words] = run.stdout.split('\0')
      words.pop() // trailing terminator
      if (verdict === 'REFUSE') {
        assert.deepEqual(words.filter((w) => w !== ''), [], `${file}: ${JSON.stringify(url)} was refused but left arguments behind`)
        continue
      }
      assert.equal(verdict, 'OK', `${file}: ${JSON.stringify(url)}`)
      accepted += 1
      assert.equal(words.length, 4, `${file}: ${JSON.stringify(url)} produced ${words.length} words`)
      const prefixes = ['--app-host=', '--app-port=', '--app-user=', '--app-database=']
      words.forEach((word, k) => {
        assert.ok(word.startsWith(prefixes[k]), `${file}: ${JSON.stringify(url)} word ${k}: ${JSON.stringify(word)}`)
        const value = word.slice(prefixes[k].length)
        assert.ok(value.length > 0, `${file}: ${JSON.stringify(url)} word ${k} is empty`)
        assert.ok(!/[\s%]/.test(value), `${file}: ${JSON.stringify(url)} word ${k} carries whitespace or an escape`)
      })
      assert.match(words[1], /^--app-port=[0-9]{1,5}$/, `${file}: the port is digits`)
    }
    assert.ok(accepted >= 3 && accepted < URLS.length, `${file}: the table must exercise both accept and refuse (accepted ${accepted})`)
  })
}
