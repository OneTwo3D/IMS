import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * Settings > Backup & Restore > Storage: no character of a stored S3/SFTP secret reaches the browser.
 */
const stored: Record<string, string> = {
  backup_s3_secret_key: 'Qz-example-secret',
  backup_sftp_password: 'Jk-example-password',
  backup_sftp_private_key: 'Pf-example-key-text',
}

function StubRemoteSettings() { return null }

mock.module('@/lib/auth/server', { namedExports: { authorizePage: async () => ({ authorized: true }) } })
// Hands back the raw value: the page must not depend on the getter having masked it.
mock.module('@/app/actions/settings', { namedExports: { getSetting: async (key: string) => stored[key] ?? null } })
mock.module('@/components/settings/backup-remote-settings', { namedExports: { BackupRemoteSettings: StubRemoteSettings } })
mock.module('@/components/settings/backup-restore', { namedExports: { BackupRestore: () => null } })
mock.module('@/components/settings/backup-schedule', { namedExports: { BackupScheduleSettings: () => null } })
mock.module('@/components/auth/access-denied', { namedExports: { AccessDenied: () => null } })

type Element = { type?: unknown; props?: Record<string, unknown> & { children?: unknown } }

function findElement(node: unknown, type: unknown): Element | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, type)
      if (found) return found
    }
    return null
  }
  const el = node as Element | null
  if (!el || typeof el !== 'object') return null
  if (el.type === type) return el
  return findElement(el.props?.children, type)
}

async function storageProps() {
  const { default: Page } = await import('@/app/(dashboard)/settings/backup/page')
  const tree = await Page({ searchParams: Promise.resolve({ tab: 'storage' }) })
  const el = findElement(tree, StubRemoteSettings)
  assert.ok(el?.props)
  return el.props as unknown as {
    s3: { secretKey: string; secretKeyConfigured: boolean }
    sftp: { password: string; passwordConfigured: boolean; privateKey: string; privateKeyConfigured: boolean }
  }
}

test('stored backup secrets are sent as a fixed mask plus a configured flag', async () => {
  const props = await storageProps()
  assert.deepEqual(
    [props.s3.secretKey, props.sftp.password, props.sftp.privateKey],
    ['****', '****', '****'],
  )
  assert.equal(props.s3.secretKeyConfigured, true)
  assert.equal(props.sftp.passwordConfigured, true)
  assert.equal(props.sftp.privateKeyConfigured, true)
  const sent = JSON.stringify(props)
  for (const secret of Object.values(stored)) assert.equal(sent.includes(secret.slice(0, 2)), false)
})

test('an unset secret is sent as empty and not configured', async () => {
  for (const key of Object.keys(stored)) delete stored[key]
  const props = await storageProps()
  assert.equal(props.s3.secretKey, '')
  assert.equal(props.s3.secretKeyConfigured, false)
  assert.equal(props.sftp.passwordConfigured, false)
  assert.equal(props.sftp.privateKeyConfigured, false)
})
