/**
 * The Firebase sending key: the service account JSON in FCM_SERVICE_ACCOUNT_JSON, raw or base64. SERVER ONLY, and the only
 * module that reads it. Nothing here logs, throws or returns any part of the value except to the FCM client.
 */
import { createPrivateKey } from 'node:crypto'

export const SERVICE_ACCOUNT_ENV = 'FCM_SERVICE_ACCOUNT_JSON'

export type ServiceAccount = { projectId: string; clientEmail: string; privateKey: string; privateKeyId: string | null }

function parse(raw: string): ServiceAccount | null {
  const text = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')
  try {
    const json = JSON.parse(text) as Record<string, unknown>
    const { project_id: projectId, client_email: clientEmail, private_key: privateKey, private_key_id: keyId } = json
    if (typeof projectId !== 'string' || !/^[a-z0-9][a-z0-9-]{2,62}$/.test(projectId)) return null
    if (typeof clientEmail !== 'string' || !clientEmail.includes('@')) return null
    if (typeof privateKey !== 'string' || createPrivateKey(privateKey).asymmetricKeyType !== 'rsa') return null
    return { projectId, clientEmail, privateKey, privateKeyId: typeof keyId === 'string' ? keyId : null }
  } catch {
    // The parser's own message can quote the input, so it is dropped here.
    return null
  }
}

export type ServiceAccountState =
  | { state: 'ok'; account: ServiceAccount }
  | { state: 'missing' }
  | { state: 'invalid' }

export function readServiceAccount(env: Record<string, string | undefined> = process.env): ServiceAccountState {
  const raw = env[SERVICE_ACCOUNT_ENV]?.trim()
  if (!raw) return { state: 'missing' }
  const account = parse(raw)
  return account ? { state: 'ok', account } : { state: 'invalid' }
}

export const SERVICE_ACCOUNT_MESSAGES = {
  ok: 'The sending key is configured.',
  missing: 'No sending key is configured on this server.',
  invalid: 'The sending key on this server cannot be read. It must be the Firebase service account JSON, as it is or base64 encoded.',
} as const
