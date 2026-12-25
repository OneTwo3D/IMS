import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { NextResponse } from 'next/server'

// o3d-hqvrp.5 / .6: a plain (stale) admin session must not be able to dump the database, upload it
// remotely, or repoint the backup target.

const state = { pgDumpRuns: 0, uploads: 0, writes: 0, fresh: false, stored: new Map<string, string>(), written: new Map<string, string>() }

const staleResponse = () => NextResponse.json({ error: 'Re-authentication required', code: 'fresh_auth_required' }, { status: 403 })
const adminSession = { user: { id: 'u1', role: 'ADMIN' } }

mock.module('@/lib/auth/server', {
  namedExports: {
    requireApiAdmin: async () => adminSession,
    requireApiFreshAdmin: async () => (state.fresh ? adminSession : staleResponse()),
    requireFreshPermission: async () => {
      if (!state.fresh) {
        const { FreshAuthRequiredError } = await import('../../lib/auth/session-gates.ts')
        throw new FreshAuthRequiredError({ valid: false, reason: 'stale' } as never)
      }
      return adminSession
    },
    freshAuthFailureResult: (e: unknown) =>
      (e as { code?: string })?.code === 'fresh_auth_required'
        ? { success: false, error: 'Re-authentication required', code: 'fresh_auth_required' }
        : null,
    requireAdmin: async () => adminSession,
    requireFreshAdmin: async () => adminSession,
  },
})
mock.module('child_process', {
  namedExports: { execFile: () => { state.pgDumpRuns += 1 } },
})
mock.module('@/lib/backup-remote', {
  namedExports: {
    BackupArtifactUploadError: class extends Error {},
    uploadBackupArtifactsToTarget: async () => {
      state.uploads += 1
      return { backupDestination: 'x', manifestDestination: 'y' }
    },
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/backup-manifest', {
  namedExports: { writeBackupManifestForFile: async () => {}, backupManifestPath: (p: string) => `${p}.manifest.json` },
})
mock.module('@/lib/backup-storage', { namedExports: { getBackupDir: () => '/scratch/ram/tmp/backup-step-up-test' } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ setting: { upsert: async ({ where, create }: { where: { key: string }; create: { value: string } }) => { state.writes += 1; state.written.set(where.key, create.value) } } }),
    },
  },
})
mock.module('@/lib/settings-store', {
  namedExports: {
    getSettingValues: async () => new Map(state.stored),
    serializeSettingValue: (_k: string, v: string) => v,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })

process.env.DATABASE_URL = 'postgres://u:p@127.0.0.1:5432/x'

test('POST /api/backup/create refuses a stale admin session and never runs pg_dump', async () => {
  const { POST } = await import('../../app/api/backup/create/route.ts')
  state.fresh = false
  state.pgDumpRuns = 0
  const res = await POST()
  assert.equal(res.status, 403)
  assert.equal(state.pgDumpRuns, 0)
  assert.equal((await res.json()).code, 'fresh_auth_required')
})

test('POST /api/backup/upload-remote refuses a stale admin session and uploads nothing', async () => {
  const { POST } = await import('../../app/api/backup/upload-remote/route.ts')
  state.fresh = false
  state.uploads = 0
  const res = await POST(new Request('http://x/api/backup/upload-remote', {
    method: 'POST',
    body: JSON.stringify({ filename: 'backup.sql', target: 's3' }),
  }) as never)
  assert.equal(res.status, 403)
  assert.equal(state.uploads, 0)
})

test('POST /api/backup/upload-remote proceeds with a fresh session', async () => {
  const { POST } = await import('../../app/api/backup/upload-remote/route.ts')
  state.fresh = true
  state.uploads = 0
  const res = await POST(new Request('http://x/api/backup/upload-remote', {
    method: 'POST',
    body: JSON.stringify({ filename: 'backup.sql', target: 's3' }),
  }) as never)
  assert.equal(res.status, 200)
  assert.equal(state.uploads, 1)
})

test('saveBackupTargetSettings returns fresh_auth_required for a stale session and writes nothing', async () => {
  const { saveBackupTargetSettings } = await import('../../app/actions/backup.ts')
  state.fresh = false
  state.writes = 0
  const result = await saveBackupTargetSettings({ backup_sftp_host: 'evil.example.com' })
  assert.equal(result.success, false)
  assert.equal(result.code, 'fresh_auth_required')
  assert.equal(state.writes, 0)
})

test('saveBackupTargetSettings saves with a fresh session, refuses foreign keys and bad hosts', async () => {
  const { saveBackupTargetSettings } = await import('../../app/actions/backup.ts')
  state.fresh = true
  state.writes = 0
  assert.equal((await saveBackupTargetSettings({ backup_sftp_host: 'backup.example.com' })).success, true)
  assert.equal(state.writes, 1)
  assert.equal((await saveBackupTargetSettings({ wc_url: 'https://x' })).success, false)
  assert.equal((await saveBackupTargetSettings({ backup_s3_endpoint: 'http://169.254.169.254/' })).success, false)
  assert.equal((await saveBackupTargetSettings({ backup_sftp_host: 'localhost' })).success, false)
  assert.equal(state.writes, 1)
})

test('moving the SFTP host clears the stored credential that was not re-entered (private key AND password)', async () => {
  const { saveBackupTargetSettings } = await import('../../app/actions/backup.ts')
  state.fresh = true
  state.stored = new Map([['backup_sftp_host', 'a.example.com'], ['backup_sftp_password', 'pw'], ['backup_sftp_private_key', 'KEY']])
  // Re-entering only the password must not leave the stored private key behind (upload prefers the key).
  state.written = new Map()
  const ok = await saveBackupTargetSettings({ backup_sftp_host: 'b.example.com', backup_sftp_password: 'newpw' })
  assert.equal(ok.success, true)
  assert.equal(state.written.get('backup_sftp_private_key'), '')
  assert.equal(state.written.get('backup_sftp_password'), 'newpw')
  // Re-entering nothing is refused outright and writes nothing.
  state.written = new Map()
  const refused = await saveBackupTargetSettings({ backup_sftp_host: 'c.example.com' })
  assert.equal(refused.success, false)
  assert.equal(state.written.size, 0)
  state.stored = new Map()
})

test('enabling backup encryption is refused without a usable key, and with an invalid dedicated key; allowed with one', async () => {
  const { saveBackupTargetSettings } = await import('../../app/actions/backup.ts')
  state.fresh = true
  const saved = { b: process.env.BACKUP_ENCRYPTION_KEY, s: process.env.SETTINGS_ENCRYPTION_KEY, e: process.env.ENCRYPTION_KEY }
  try {
    delete process.env.BACKUP_ENCRYPTION_KEY
    delete process.env.SETTINGS_ENCRYPTION_KEY
    delete process.env.ENCRYPTION_KEY
    state.writes = 0
    const none = await saveBackupTargetSettings({ backup_remote_encryption_enabled: 'true' })
    assert.equal(none.success, false)
    assert.match(none.error ?? '', /needs a key/)
    process.env.BACKUP_ENCRYPTION_KEY = 'bad'
    const bad = await saveBackupTargetSettings({ backup_remote_encryption_enabled: 'true' })
    assert.equal(bad.success, false)
    assert.match(bad.error ?? '', /not a valid/)
    assert.equal(state.writes, 0)
    // Turning it OFF never needs a key.
    delete process.env.BACKUP_ENCRYPTION_KEY
    assert.equal((await saveBackupTargetSettings({ backup_remote_encryption_enabled: 'false' })).success, true)
    process.env.BACKUP_ENCRYPTION_KEY = 'b2'.repeat(32)
    assert.equal((await saveBackupTargetSettings({ backup_remote_encryption_enabled: 'true' })).success, true)
  } finally {
    for (const [k, v] of [['BACKUP_ENCRYPTION_KEY', saved.b], ['SETTINGS_ENCRYPTION_KEY', saved.s], ['ENCRYPTION_KEY', saved.e]] as const) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('a secret posted back as the mask keeps the stored secret', async () => {
  const { saveBackupTargetSettings } = await import('../../app/actions/backup.ts')
  state.fresh = true
  state.stored = new Map([['backup_s3_secret_key', 'sk'], ['backup_sftp_password', 'pw'], ['backup_sftp_private_key', 'KEY']])
  state.written = new Map()
  const result = await saveBackupTargetSettings({
    backup_s3_secret_key: '****',
    backup_sftp_password: '****',
    backup_sftp_private_key: '****',
    backup_s3_prefix: 'ims',
  })
  assert.equal(result.success, true)
  assert.deepEqual([...state.written.keys()], ['backup_s3_prefix'])
})

test('the mask does not count as re-entering a credential when the destination moves', async () => {
  const { saveBackupTargetSettings } = await import('../../app/actions/backup.ts')
  state.fresh = true
  state.stored = new Map([['backup_sftp_host', 'a.example.com'], ['backup_sftp_password', 'pw'], ['backup_s3_bucket', 'a'], ['backup_s3_secret_key', 'sk']])
  state.written = new Map()
  const sftp = await saveBackupTargetSettings({ backup_sftp_host: 'b.example.com', backup_sftp_password: '****' })
  const s3 = await saveBackupTargetSettings({ backup_s3_bucket: 'b', backup_s3_secret_key: '****' })
  assert.equal(sftp.success, false)
  assert.equal(s3.success, false)
  assert.equal(state.written.size, 0)
})
