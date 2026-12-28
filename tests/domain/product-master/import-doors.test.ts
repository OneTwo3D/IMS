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

/** The lines of a file that bring in a module of the import folder. */
function reaches(file: string, content: string): string[] {
  return content.split('\n').filter((line) => {
    const specifiers = [...line.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^import\s+)['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    return specifiers.some((specifier) => {
      const target = specifier.startsWith('@/') ? specifier.slice(2) : specifier.startsWith('.') ? path.posix.join(path.posix.dirname(file), specifier) : specifier
      return target === FOLDER || target.startsWith(`${FOLDER}/`)
    }) && !TYPE_ONLY.test(line.trim())
  })
}

test('the scan sees an import of the folder in every form', () => {
  for (const line of [
    "import { importBrand } from '@/lib/domain/product-master/import/taxonomy'",
    "const { IMPORT_DOOR } = await import('@/lib/domain/product-master/import/door')",
    "export * from '../domain/product-master/import/taxonomy'",
    "} from '@/lib/domain/product-master/import/term-links'",
  ]) assert.equal(reaches('lib/x/y.ts', line).length, 1, line)
  assert.equal(reaches('lib/domain/product-master/taxonomy/common.ts', "import { IMPORT_DOOR } from '../import/door'").length, 1, 'a value import of the mark is not the type')
})

test('the application imports nothing of the import folder', () => {
  const files = ['app', 'components', 'lib', 'jobs'].filter((directory) => readdirSync(ROOT).includes(directory)).flatMap(sources).filter((file) => !file.startsWith(`${FOLDER}/`))
  assert.ok(files.includes('app/actions/product-taxonomy.ts') && files.includes('lib/domain/product-master/taxonomy/common.ts'), 'PRECONDITION: the actions and the setters are scanned')
  const found = files.flatMap((file) => reaches(file, readFileSync(path.join(ROOT, file), 'utf8')).map((line) => `${file}: ${line.trim()}`))
  assert.deepEqual(found, [])
})

test('the actions hand no setter anything beyond what a person gives it', () => {
  const actions = readFileSync(path.join(ROOT, 'app/actions/product-taxonomy.ts'), 'utf8')
  assert.ok(!actions.includes('IMPORT_DOOR') && !/\.\.\.(args|input|rest)\b/.test(actions), 'a spread of what the browser sent could reach the door argument')
})
