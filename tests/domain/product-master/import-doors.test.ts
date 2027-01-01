import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

/**
 * NO SCREEN OR ACTION REACHES THE IMPORT'S DOORS. The setters of the taxonomy open them only for `IMPORT_DOOR`, which lives with the import's entries in lib/domain/product-master/import/.
 * The application (app/, components/, lib/, the job entry points) therefore imports nothing of that folder, directly or through another module of it: a script does.
 */
const ROOT = process.cwd()
const FOLDER = 'lib/domain/product-master/import'
/** A type is gone when the code runs and opens nothing: the setters name the mark to compare with it, and the connector names the transport it implements. */
const TYPE_ONLY = /^import type \{[^}]*\} from '[^']+'$/

function sources(directory: string): string[] {
  return readdirSync(path.join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
    const relative = `${directory}/${entry.name}`
    if (entry.isDirectory()) return entry.name === 'node_modules' || relative === 'app/generated' ? [] : sources(relative)
    return /\.(ts|tsx|mts|js|mjs|cjs)$/.test(entry.name) ? [relative] : []
  })
}

/** The setters compare with the mark, so they import it. They do not hand it on. */
const HOLDS_THE_MARK = 'lib/domain/product-master/taxonomy/common.ts'
/** The programs of scripts/ may import the folder, so the application imports none of them. */
const CLOSED = [FOLDER, 'scripts']

/** What a file brings in of the closed folders, over its whole text: a statement may run over lines. */
function reaches(file: string, content: string): string[] {
  const statements = content.matchAll(/(\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"`])([^'"`\n]+)\2/g)
  return [...statements].flatMap((match) => {
    const specifier = match[3]!
    const target = specifier.startsWith('@/') ? specifier.slice(2) : specifier.startsWith('.') ? path.posix.join(path.posix.dirname(file), specifier) : specifier
    if (!CLOSED.some((folder) => target === folder || target.startsWith(`${folder}/`))) return []
    if (file === HOLDS_THE_MARK && target === `${FOLDER}/door`) return []
    // The whole statement, from the `import` or `export` that began it.
    const before = content.slice(0, match.index)
    const statement = content.slice(Math.max(before.lastIndexOf('\nimport '), before.lastIndexOf('\nexport '), 0), match.index + match[0].length).trim()
    return TYPE_ONLY.test(statement) ? [] : [statement]
  })
}

test('the scan sees an import of a closed folder in every form', () => {
  for (const line of [
    "import { importBrand } from '@/lib/domain/product-master/import/taxonomy'",
    "const { IMPORT_DOOR } = await import('@/lib/domain/product-master/import/door')",
    "const x = await import(\n  '@/lib/domain/product-master/import/taxonomy'\n)",
    'const y = await import(`@/lib/domain/product-master/import/taxonomy`)',
    "export * from '../domain/product-master/import/taxonomy'",
    "import {\n  linkTerm,\n} from '@/lib/domain/product-master/import/term-links'",
    "import { run } from '../../scripts/import-product-master'",
  ]) assert.equal(reaches('lib/x/y.ts', line).length, 1, line)
  assert.equal(reaches('lib/x/y.ts', "import type {\n  ProductMasterTransport,\n} from '@/lib/domain/product-master/import/read'").length, 0)
  assert.equal(reaches('lib/domain/product-master/taxonomy/terms.ts', "import { IMPORT_DOOR } from '../import/door'").length, 1, 'one module holds the mark')
})

test('the application imports nothing of the import folder', () => {
  const roots = readdirSync(ROOT).filter((name) => /^(instrumentation|instrumentation-client|proxy|middleware|sentry\..*)\.(ts|mts|js)$/.test(name))
  const files = [...['app', 'components', 'lib', 'jobs'].filter((directory) => readdirSync(ROOT).includes(directory)).flatMap(sources), ...roots].filter((file) => !file.startsWith(`${FOLDER}/`))
  for (const expected of ['app/actions/product-taxonomy.ts', HOLDS_THE_MARK, 'instrumentation.ts', 'proxy.ts']) assert.ok(files.includes(expected), `PRECONDITION: ${expected} is scanned`)
  const found = files.flatMap((file) => reaches(file, readFileSync(path.join(ROOT, file), 'utf8')).map((statement) => `${file}: ${statement}`))
  assert.deepEqual(found, [])
  assert.ok(!/export\s*(\{[^}]*IMPORT_DOOR|\*[^\n]*import\/door|(const|let|var)\b[^\n=]*=\s*IMPORT_DOOR)/.test(readFileSync(path.join(ROOT, HOLDS_THE_MARK), 'utf8')), 'the holder does not hand the mark on')
})

test('the actions hand no setter anything beyond what a person gives it', () => {
  const actions = readFileSync(path.join(ROOT, 'app/actions/product-taxonomy.ts'), 'utf8')
  assert.ok(!actions.includes('IMPORT_DOOR') && !/\.\.\.(args|input|rest)\b/.test(actions), 'a spread of what the browser sent could reach the door argument')
})
