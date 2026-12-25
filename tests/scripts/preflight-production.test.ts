import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

import {
  formatPreflightResult,
  runProductionPreflight,
  type PreflightResult,
} from '../../scripts/preflight-production.ts'
import { createTempDir, withTempDir } from './temp-dir.ts'

async function withStorageDirs<T>(fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
  return withTempDir('ims-preflight-test-', async (root) => {
    const uploadRoot = path.join(root, 'uploads')
    const publicUploadRoot = path.join(root, 'public-uploads')
    const invoicePdfRoot = path.join(root, 'invoice-pdfs')
    const backupRoot = path.join(root, 'backups')
    await Promise.all([
      mkdir(path.join(uploadRoot, 'invoices'), { recursive: true }),
      mkdir(path.join(uploadRoot, 'quarantine', 'invoices'), { recursive: true }),
      mkdir(path.join(publicUploadRoot, 'avatars'), { recursive: true }),
      mkdir(path.join(publicUploadRoot, 'branding'), { recursive: true }),
      mkdir(invoicePdfRoot, { recursive: true }),
      mkdir(backupRoot, { recursive: true }),
    ])
    return await fn({
      UPLOAD_STORAGE_DIR: uploadRoot,
      PUBLIC_UPLOAD_STORAGE_DIR: publicUploadRoot,
      INVOICE_PDF_STORAGE_DIR: invoicePdfRoot,
      BACKUP_DIR: backupRoot,
    })
  })
}

function baseEnv(storage: Record<string, string>): Record<string, string> {
  return {
    ...storage,
    NODE_ENV: 'production',
    IMS_INSTANCE_ROLE: 'production',
    AUTH_SECRET: 'auth_secret_value_with_32_chars_ok',
    DATABASE_URL: 'postgresql://imsuser:password@localhost:5432/ims',
    NEXT_PUBLIC_APP_URL: 'https://localhost:3001',
    AUTH_URL: 'https://localhost:3001',
    CRON_SECRET: 'cron_secret_value_with_32_chars_ok',
    SETTINGS_ENCRYPTION_KEY: 'settings_key_value_with_32_chars',
    FILE_SCAN_MODE: 'disabled',
    ALLOW_DATABASE_RESTORE: 'false',
    ALLOW_DATABASE_RESTORE_UPLOAD: 'false',
    PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero',
  }
}

function assertStatus(result: PreflightResult, id: string, status: 'pass' | 'fail' | 'warn'): void {
  assert.ok(result.checks.some((check) => check.id === id && check.status === status), `${id} should be ${status}`)
}

function assertFailed(result: PreflightResult, id: string): void {
  assertStatus(result, id, 'fail')
}

test('production preflight passes with explicit production-like configuration', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({ env: baseEnv(storage) })

    assert.equal(result.ok, true)
    assertStatus(result, 'database-url', 'pass')
    assertStatus(result, 'file-scan-mode', 'warn')
  })
})

test('production preflight requires explicit invoice PDF storage configuration', async () => {
  await withStorageDirs(async (storage) => {
    const env = baseEnv(storage)
    delete env.INVOICE_PDF_STORAGE_DIR

    const result = await runProductionPreflight({ env })

    assert.equal(result.ok, false)
    assertFailed(result, 'invoice-pdf-storage-dir')
  })
})

test('production preflight treats empty invoice PDF storage configuration as missing', async () => {
  await withStorageDirs(async (storage) => {
    const env = { ...baseEnv(storage), INVOICE_PDF_STORAGE_DIR: '' }

    const result = await runProductionPreflight({ env })

    assert.equal(result.ok, false)
    assertFailed(result, 'invoice-pdf-storage-dir')
  })
})

test('production preflight fails without printing secret values', async () => {
  await withStorageDirs(async (storage) => {
    const invalidSettingsKey = 'tiny-key-value'
    const env = {
      ...baseEnv(storage),
      AUTH_SECRET: 'CHANGE_ME_generate_with_openssl_rand_-base64_32',
      CRON_SECRET: '',
      SETTINGS_ENCRYPTION_KEY: invalidSettingsKey,
    }

    const result = await runProductionPreflight({ env })
    const output = formatPreflightResult(result)

    assert.equal(result.ok, false)
    assertFailed(result, 'auth-secret')
    assertFailed(result, 'cron-secret')
    assertFailed(result, 'settings-encryption-key')
    assert.doesNotMatch(output, /CHANGE_ME_generate_with_openssl_rand/)
    assert.doesNotMatch(output, new RegExp(invalidSettingsKey))
    assert.doesNotMatch(output, /auth_secret_value_with_32_chars_ok/)
  })
})

test('production preflight rejects common placeholder secret shapes', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        AUTH_SECRET: '<your-secret>',
        CRON_SECRET: 'CHANGE-ME',
        SETTINGS_ENCRYPTION_KEY: '__SECRET__',
      },
    })

    assert.equal(result.ok, false)
    assertFailed(result, 'auth-secret')
    assertFailed(result, 'cron-secret')
    assertFailed(result, 'settings-encryption-key')
  })
})

test('production preflight rejects the shipped dev AUTH_SECRET placeholder (onetwo3d-ims-ey8j)', async () => {
  await withStorageDirs(async (storage) => {
    // This exact 50-char value was found live in .env; it is long enough to pass
    // a naive length check and does not contain "change-me", so it must be caught
    // by the placeholder-shape guard.
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        AUTH_SECRET: 'dev-secret-please-change-this-in-production-32chars',
      },
    })

    assert.equal(result.ok, false)
    assertFailed(result, 'auth-secret')
  })
})

test('production preflight fails for settings encryption keys using fallback derivation shapes', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        SETTINGS_ENCRYPTION_KEY: 'not-32-bytes-but-long-enough-to-hash',
      },
    })

    assert.equal(result.ok, false)
    assertStatus(result, 'settings-encryption-key', 'fail')
  })
})

test('production preflight accepts base64 settings encryption keys that decode to 32 bytes', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
      },
    })

    assert.equal(result.ok, true)
    assertStatus(result, 'settings-encryption-key', 'pass')
  })
})

test('production preflight fails when restore kill switches are enabled', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        ALLOW_DATABASE_RESTORE: 'true',
        ALLOW_DATABASE_RESTORE_UPLOAD: 'true',
      },
    })

    assert.equal(result.ok, false)
    assertFailed(result, 'database-restore')
    assertFailed(result, 'database-restore-upload')
  })
})

test('production preflight fails outside production', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        NODE_ENV: 'test',
      },
    })

    assert.equal(result.ok, false)
    assertFailed(result, 'node-env')
  })
})

test('production preflight requires https app and auth urls', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        NEXT_PUBLIC_APP_URL: 'http://localhost:3001',
        AUTH_URL: 'http://localhost:3001',
      },
    })

    assert.equal(result.ok, false)
    assertFailed(result, 'app-url')
    assertFailed(result, 'auth-url')
  })
})

test('production preflight fails when app and auth url origins differ', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        NEXT_PUBLIC_APP_URL: 'https://ims.onetwo3d.test',
        AUTH_URL: 'https://auth.onetwo3d.test',
      },
    })

    assert.equal(result.ok, false)
    assertFailed(result, 'auth-url-origin')
  })
})

test('production preflight validates database url protocol and database name', async () => {
  await withStorageDirs(async (storage) => {
    const badProtocol = await runProductionPreflight({
      env: { ...baseEnv(storage), DATABASE_URL: 'mysql://localhost/ims' },
    })
    assertFailed(badProtocol, 'database-url')

    const missingDb = await runProductionPreflight({
      env: { ...baseEnv(storage), DATABASE_URL: 'postgresql://localhost/?sslmode=require' },
    })
    assertFailed(missingDb, 'database-url')

    const adminDb = await runProductionPreflight({
      env: { ...baseEnv(storage), DATABASE_URL: 'postgresql://localhost/postgres' },
    })
    assert.equal(adminDb.ok, true)
    assertStatus(adminDb, 'database-url', 'warn')
  })
})

test('production preflight can run an opt-in database connectivity check', async () => {
  await withStorageDirs(async (storage) => {
    // o3d-1izw: PREFLIGHT_DB_CONNECT now also arms the WMS push-state schema check, which opens
    // its own connection. Doubled here for the same reason `dbConnect` is — this test is about
    // connectivity, and an un-doubled check would fail it by trying to reach a real database.
    const schemaOk = async () => ['AMBIGUOUS_CREATE']
    const pass = await runProductionPreflight({
      env: { ...baseEnv(storage), PREFLIGHT_DB_CONNECT: 'true' },
      dbConnect: async () => undefined,
      readWmsPushStates: schemaOk,
    })
    assert.equal(pass.ok, true)
    assertStatus(pass, 'database-connectivity', 'pass')

    const fail = await runProductionPreflight({
      env: { ...baseEnv(storage), PREFLIGHT_DB_CONNECT: 'true' },
      readWmsPushStates: schemaOk,
      dbConnect: async () => {
        throw new Error('connection refused')
      },
    })
    assert.equal(fail.ok, false)
    assertFailed(fail, 'database-connectivity')
  })
})

test('production preflight requires trusted proxy config when deployment marks proxy usage', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        REQUIRE_TRUSTED_PROXY_CONFIG: 'true',
      },
    })

    assert.equal(result.ok, false)
    assertFailed(result, 'trusted-proxy')
  })
})

test('production preflight rejects invalid and trust-everyone proxy ranges', async () => {
  await withStorageDirs(async (storage) => {
    const invalidIp = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        TRUSTED_PROXY_IPS: 'not-an-ip',
      },
    })
    assertFailed(invalidIp, 'trusted-proxy')

    const trustEveryone = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        TRUSTED_PROXY_CIDRS: '0.0.0.0/0,::/0',
      },
    })
    assertFailed(trustEveryone, 'trusted-proxy')
  })
})

// o3d-esha item 13: the old log-level check was the ONLY reader of LOG_LEVEL and
// it read the value solely to comment on it ("LOG_LEVEL is not debug"), which
// implied a logging control the codebase does not have — there is no logger
// module, output is plain console.* at fixed severity. Preflight now says so.
test('production preflight no longer implies LOG_LEVEL controls logging', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        LOG_LEVEL: 'debug',
      },
    })

    assert.equal(result.ok, true)
    assert.equal(result.checks.some((check) => check.id === 'log-level'), false)
    assertStatus(result, 'retired-env-var:LOG_LEVEL', 'warn')

    const check = result.checks.find((entry) => entry.id === 'retired-env-var:LOG_LEVEL')
    assert.ok(check)
    assert.match(check.message, /no logger module/)
  })
})

test('production preflight fails when scanner command health fails', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        FILE_SCAN_MODE: 'command',
        FILE_SCAN_COMMAND_ARGV: '["scanner","{file}"]',
      },
      scanHealth: async () => ({ mode: 'command', status: 'error', reason: 'spawn-error' }),
    })

    assert.equal(result.ok, false)
    assertFailed(result, 'file-scan-mode')
  })
})

test('production preflight passes when scanner command health is clean', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: {
        ...baseEnv(storage),
        FILE_SCAN_MODE: 'command',
        FILE_SCAN_COMMAND_ARGV: '["scanner","{file}"]',
      },
      scanHealth: async () => ({ mode: 'command', status: 'clean' }),
    })

    assert.equal(result.ok, true)
    assertStatus(result, 'file-scan-mode', 'pass')
  })
})

test('production preflight reports missing storage subdirectories with expected paths', async (t) => {
  const root = await createTempDir('ims-preflight-missing-storage-', t)
  {
    // Deliberately use a fresh root rather than withStorageDirs so every
    // storage path, including invoicePdfStorage, exercises the missing path.
    const result = await runProductionPreflight({
      env: baseEnv({
        UPLOAD_STORAGE_DIR: path.join(root, 'uploads'),
        PUBLIC_UPLOAD_STORAGE_DIR: path.join(root, 'public-uploads'),
        INVOICE_PDF_STORAGE_DIR: path.join(root, 'invoice-pdfs'),
        BACKUP_DIR: path.join(root, 'backups'),
      }),
    })

    assert.equal(result.ok, false)
    assertFailed(result, 'invoiceUploads')
    assertFailed(result, 'invoicePdfStorage')
    const output = formatPreflightResult(result)
    assert.match(output, /uploads\/invoices/)
    assert.match(output, /uploads\/quarantine\/invoices/)
    assert.match(output, /public-uploads\/avatars/)
    assert.match(output, /public-uploads\/branding/)
    assert.match(output, /invoice-pdfs/)
    assert.match(output, /backups/)
  }
})

test('production preflight output includes stable markers and display names', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({ env: baseEnv(storage) })
    const output = formatPreflightResult(result)

    assert.match(output, /- PASS NODE_ENV: NODE_ENV is production\./)
    assert.match(output, /- WARN FILE_SCAN_MODE: Upload malware scanning is disabled: uploaded files are stored without being scanned\./)
    assert.match(output, /Production preflight passed\./)
  })
})

// o3d-tj6v: WC_SYNC_STATUSES / WC_USE_WEBHOOKS / WC_POLL_INTERVAL_MINUTES were
// documented as controls and read by nothing. Deleting the documentation stops
// new operators being misled; these checks are what tells the operators who
// already have the installer-written lines in .env that they are not in force.
test('production preflight warns that a retired environment variable is not in force and names the real control', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: { ...baseEnv(storage), WC_SYNC_STATUSES: 'processing' },
    })

    // Not a blocker: install.sh wrote this line into every existing .env, so
    // failing here would block every upgrade rather than inform anyone.
    assert.equal(result.ok, true)
    assertStatus(result, 'retired-env-var:WC_SYNC_STATUSES', 'warn')

    const check = result.checks.find((entry) => entry.id === 'retired-env-var:WC_SYNC_STATUSES')
    assert.ok(check)
    assert.match(check.message, /nothing reads it/)
    assert.match(check.message, /wc_sync_order_statuses/)
    assert.match(check.message, /Settings -> Sync -> WooCommerce/)
  })
})

test('production preflight reports every retired environment variable that is set, and no others', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: { ...baseEnv(storage), WC_USE_WEBHOOKS: 'true', WC_POLL_INTERVAL_MINUTES: '5', WC_SYNC_STATUSES: '' },
    })

    const retired = result.checks.filter((check) => check.id.startsWith('retired-env-var:')).map((check) => check.id)
    assert.deepEqual(retired.sort(), ['retired-env-var:WC_POLL_INTERVAL_MINUTES', 'retired-env-var:WC_USE_WEBHOOKS'])

    const poll = result.checks.find((check) => check.id === 'retired-env-var:WC_POLL_INTERVAL_MINUTES')
    assert.ok(poll)
    // The poll cadence is the wc-reconcile cron schedule (lib/cron-jobs/woocommerce.ts),
    // NOT the wc_sync_interval_minutes settings field, which has no runtime reader either.
    assert.match(poll.message, /wc-reconcile cron schedule/)
    assert.doesNotMatch(poll.message, /wc_sync_interval_minutes/)
  })
})

test('production preflight never echoes the value of a retired environment variable', async () => {
  await withStorageDirs(async (storage) => {
    const secretish = 'retired-value-that-must-not-be-printed'
    const result = await runProductionPreflight({
      env: { ...baseEnv(storage), WC_SYNC_STATUSES: secretish },
    })

    const output = formatPreflightResult(result)
    // Assert the warning IS emitted as well, so this cannot pass by the check
    // simply not running — the retired set holds REDIS_PASSWORD-class secrets.
    assert.match(output, /- WARN WC_SYNC_STATUSES: WC_SYNC_STATUSES is set but nothing reads it/)
    assert.doesNotMatch(output, new RegExp(secretish))
  })
})

test('production preflight passes the retired environment variable check when none are set', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({
      env: { ...baseEnv(storage), WC_SYNC_STATUSES: '', WC_USE_WEBHOOKS: '', WC_POLL_INTERVAL_MINUTES: '' },
    })

    assertStatus(result, 'retired-env-vars', 'pass')
    assert.equal(result.checks.some((check) => check.id.startsWith('retired-env-var:')), false)
  })
})

test('production preflight FAILS when Xeroom owns sales invoices and credit notes but the producer hold is not enforced for xero', async () => {
  await withStorageDirs(async (storage) => {
    for (const value of ['', 'woocommerce', 'mintsoft,woocommerce']) {
      const result = await runProductionPreflight({ env: { ...baseEnv(storage), PRODUCER_HOLD_ENFORCED_DESTINATIONS: value } })
      assert.equal(result.ok, false, `value "${value}" must fail`)
      assertFailed(result, 'producer-hold-xero')
      const check = result.checks.find((c) => c.id === 'producer-hold-xero')!
      assert.match(check.message, /sales\.invoice.*sales\.credit-note|sales\.credit-note/)
      assert.match(check.message, /PRODUCER_HOLD_ENFORCED_DESTINATIONS=xero/)
    }
  })
})

test('production preflight passes the producer-hold check when xero, all, or a list that names xero is enforced (a misspelling enforces everything)', async () => {
  await withStorageDirs(async (storage) => {
    for (const value of ['xero', 'all', 'woocommerce,xero']) {
      const result = await runProductionPreflight({ env: { ...baseEnv(storage), PRODUCER_HOLD_ENFORCED_DESTINATIONS: value } })
      assertStatus(result, 'producer-hold-xero', 'pass')
    }
  })
})

test('a misspelled producer hold value does not fail the preflight (every destination is held) but WARNS that it holds all of them', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({ env: { ...baseEnv(storage), PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xer0' } })
    assertStatus(result, 'producer-hold-xero', 'warn')
    assert.match(result.checks.find((c) => c.id === 'producer-hold-xero')!.message, /EVERY destination/)
    assert.equal(result.ok, true)
  })
})

test('production preflight passes the CSP check when the policy is enforced, set or by default', async () => {
  await withStorageDirs(async (storage) => {
    for (const env of [baseEnv(storage), { ...baseEnv(storage), CSP_MODE: 'enforce' }]) {
      assertStatus(await runProductionPreflight({ env }), 'csp-mode', 'pass')
    }
  })
})

test('production preflight warns, without failing, when the CSP is not enforced', async () => {
  await withStorageDirs(async (storage) => {
    for (const mode of ['report-only', 'off']) {
      const result = await runProductionPreflight({ env: { ...baseEnv(storage), CSP_MODE: mode } })
      assert.equal(result.ok, true)
      assertStatus(result, 'csp-mode', 'warn')
      assert.match(formatPreflightResult(result), /- WARN CSP_MODE: The Content-Security-Policy is not enforced/)
    }
  })
})

test('production preflight warns about an unrecognised CSP_MODE and says the policy is enforced', async () => {
  await withStorageDirs(async (storage) => {
    const result = await runProductionPreflight({ env: { ...baseEnv(storage), CSP_MODE: 'report' } })
    assert.equal(result.ok, true)
    assertStatus(result, 'csp-mode', 'warn')
    assert.match(formatPreflightResult(result), /- WARN CSP_MODE: .*not a recognised value.*enforced/)
  })
})
