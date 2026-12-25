// Pure parsing helpers for scripts/check-prisma-drift.mjs (kept side-effect free so tests can import them).

// npm/npx print their own diagnostics ("npm notice New major version of npm available!",
// "npm warn exec ...") to stderr. They are not Prisma output and never drift.
const NPM_DIAGNOSTIC = /^npm (?:notice|warn)(?:\s|$)/i

export function stripDiagnostics(output) {
  return output
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim()
      if (!trimmed) return false
      if (NPM_DIAGNOSTIC.test(trimmed)) return false
      if (trimmed.startsWith('Loaded Prisma config from ')) return false
      if (trimmed.startsWith('Prisma schema loaded from ')) return false
      if (trimmed.startsWith('Datasource "')) return false
      if (trimmed === 'No difference detected.') return false
      return true
    })
}

export function parseBlocks(lines) {
  const blocks = []
  let current = null

  for (const line of lines) {
    if (!line.startsWith('  ')) {
      current = { header: line.trim(), details: [] }
      blocks.push(current)
      continue
    }

    if (!current) {
      current = { header: '(unscoped output)', details: [] }
      blocks.push(current)
    }

    current.details.push(line.trim())
  }

  return blocks
}
