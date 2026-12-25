import assert from 'node:assert/strict'
import test from 'node:test'

import { parseBlocks, stripDiagnostics } from '../../scripts/lib/prisma-drift-output.mjs'

const NPM_NOTICES = [
  'npm notice',
  'npm notice New major version of npm available! 10.9.0 -> 11.6.0',
  'npm notice Changelog: <https://github.com/npm/cli/releases/tag/v11.6.0>',
  'npm notice To update run: npm install -g npm@11.6.0',
  'npm warn exec The following package was not found and will be installed: prisma@7.0.0',
]

test('npm notice/warn lines are not drift', () => {
  assert.deepEqual(stripDiagnostics(NPM_NOTICES.join('\n')), [])
})

test('prisma diagnostics plus npm notices yield no drift lines', () => {
  const out = [
    'Loaded Prisma config from prisma.config.ts.',
    'Prisma schema loaded from prisma/schema.prisma',
    'Datasource "db": PostgreSQL database',
    'No difference detected.',
    ...NPM_NOTICES,
  ].join('\n')
  assert.deepEqual(stripDiagnostics(out), [])
})

test('real drift still surfaces alongside npm notices', () => {
  const out = [
    'Prisma schema loaded from prisma/schema.prisma',
    '[*] Changed the `products` table',
    '  [+] Added column `foo`',
    ...NPM_NOTICES,
  ].join('\n')
  const lines = stripDiagnostics(out)
  assert.deepEqual(lines, ['[*] Changed the `products` table', '  [+] Added column `foo`'])
  assert.deepEqual(parseBlocks(lines), [
    { header: '[*] Changed the `products` table', details: ['[+] Added column `foo`'] },
  ])
})

test('unrecognised stderr lines are still surfaced, not silently dropped', () => {
  for (const line of ['Error: connect ECONNREFUSED 127.0.0.1:5432', 'notice: something', 'npmnotice x', 'some npm notice here']) {
    assert.deepEqual(stripDiagnostics(`${line}\nnpm notice hi`), [line])
  }
})
