import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

/**
 * A FAILED `exec {VAR}<file` DOES NOT END A SHELL BY ITSELF: that takes `errexit`, which is off in a
 * shell that never set it and suspended for a function called on the left of `||`. So each library
 * function that opens a descriptor must ask whether it got one, and refuse in its own words.
 *
 * The open is made to fail with `ulimit -n 10`: `exec {VAR}<` allocates from 10 up, so it is refused
 * for every account, root included, while the low descriptors the shell needs stay usable.
 */
const LIB = join(process.cwd(), 'scripts/lib')
const ROOT = mkdtempSync(join(tmpdir(), 'failed-exec-'))
after(() => rmSync(ROOT, { recursive: true, force: true }))

const SHELLS = [
  ['errexit off', 'set -uo pipefail'],
  ['errexit on, called on the left of ||', 'set -euo pipefail'],
] as const

function run(options: string, lib: string, lines: string[]) {
  const script = [
    options,
    'die() { printf \'DIE: %s\\n\' "$*" >&2; exit 1; }',
    'warn() { printf \'WARN: %s\\n\' "$*" >&2; }',
    `source '${join(LIB, lib)}'`,
    ...lines,
  ].join('\n')
  return spawnSync('bash', ['-c', script], { encoding: 'utf8' })
}

for (const [label, options] of SHELLS) {
  test(`open_root_owned_ancestry refuses when its descriptor cannot be opened (${label})`, () => {
    const got = run(options, 'cutover-namespace.sh', [
      // The walk itself is not what is under test, and it judges the ownership of every ancestor.
      'enter_root_owned_ancestry() { cd "$1" || return 1; IMS_ROOT_ANCESTRY_INODE="$(stat -c %d:%i .)"; ulimit -S -n 10; }',
      `cd '${LIB}'`,
      'rc=0',
      `open_root_owned_ancestry '${ROOT}' 'the backup directory' || rc=$?`,
      'echo "RC=${rc} FD=[${IMS_ROOT_ANCESTRY_FD}] PWD=$(pwd -P)"',
      'echo "REASON=${IMS_ROOT_ANCESTRY_REASON}"',
    ])
    assert.match(got.stdout, new RegExp(`^RC=1 FD=\\[\\] PWD=${LIB}$`, 'm'), `${got.stdout}${got.stderr}`)
    assert.match(got.stdout, /^REASON=.*could not open a descriptor on it/m, `${got.stdout}${got.stderr}`)
  })

  test(`open_private_new_file refuses when its descriptor cannot be opened (${label})`, () => {
    const got = run(options, 'cutover-namespace.sh', [
      'ulimit -S -n 10',
      'rc=0',
      `open_private_new_file '${ROOT}' dump.partial 'the dump' || rc=$?`,
      'echo "RC=${rc} FD=[${IMS_PRIVATE_FILE_FD}]"',
    ])
    assert.match(got.stdout, /^RC=1 FD=\[\]$/m, `${got.stdout}${got.stderr}`)
    assert.match(got.stderr, /could not then be opened for writing/)
  })

  for (const [entry, expected] of [
    ['_fence_bind_record_to_standing', /^refused\|.*could not be opened by this run/m],
    ['_fence_raise_critical_section entry state', /^NOT FENCED: .*could not be opened by this run/m],
  ] as const) {
    test(`${entry.split(' ')[0]} refuses when the record lock cannot be opened (${label})`, () => {
      const got = run(options, 'db-fence-protected.sh', [
        // The library's own record path is readonly and is never opened here: the open is refused first.
        '_fence_record_lock_ready() { return 0; }',
        '_fence_bind_record_locked() { echo BOUND; }',
        '_fence_raise_bind_and_run() { echo RAISED; }',
        'ulimit -S -n 10',
        'rc=0',
        `${entry} || rc=$?`,
        'printf \'\\nRC=%s\\n\' "${rc}"',
      ])
      const all = `${got.stdout}${got.stderr}`
      assert.match(got.stdout, /^RC=1$/m, all)
      assert.match(all, expected)
      assert.doesNotMatch(got.stdout, /BOUND|RAISED/)
    })
  }
}
