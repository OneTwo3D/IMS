import assert from 'node:assert/strict'
import test from 'node:test'

/** The arguments of `npm run product-master:import` (scripts/import-product-master.ts): anything it does not know is refused before anything is read. */
process.env.DATABASE_URL ??= 'postgresql://nobody@127.0.0.1:1/none'

test('usage errors are refused with exit code 3', async () => {
  const { runImportCli } = await import('@/scripts/import-product-master')
  const asked: string[] = []
  const options = {
    stdout: { log: () => {} }, stderr: { error: (line: string) => { asked.push(line) } },
    maintenance: async () => { throw new Error('reached') }, disconnect: async () => {},
  }
  for (const argv of [['--nonsense'], ['--limit', '1'], ['--product', 'A'], ['--confirm-overwrite', 'content'], ['--plan', '--apply'], ['--apply', '--limit', '0'], ['--apply', '--limit', 'x'], ['--apply', '--product'], ['--apply', '--report', 'a', '--report', 'b']]) {
    assert.equal(await runImportCli({ ...options, argv }), 3, argv.join(' '))
  }
  assert.ok(asked.every((line) => line.startsWith('Usage:')))
})
