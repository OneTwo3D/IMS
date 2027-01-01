/** What a trace may say of a failed provider answer. The answer comes from outside: nothing of it is copied but a known reason and a code word. */

export type ProviderFailureReason = 'timeout' | 'error' | 'unconfigured' | 'not_requested' | 'other'

const REASONS = ['timeout', 'error', 'unconfigured', 'not_requested']

export function providerFailure(answer: { reason?: unknown; code?: unknown }): { reason: string; code: string } {
  const { reason, code } = answer
  return {
    reason: typeof reason === 'string' && REASONS.includes(reason) ? reason : 'other',
    code: typeof code !== 'string' ? 'missing' : /^[a-z0-9_]{1,60}$/.test(code) ? code : 'other',
  }
}
