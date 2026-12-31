import Anthropic from '@anthropic-ai/sdk'

import type { TargetLocale } from './glossary'

/**
 * THE ONE CALL TO THE TRANSLATION SERVICE (the Messages API of the installed SDK: `messages.create` with `output_config.format`, read from its types).
 *
 * The product's texts are sent as a JSON field of the user message, never as part of the instruction, and the answer is ordered by a JSON schema. One attempt: the SDK's own retries are off,
 * so that every request is one reserved and counted call. Nothing of an error of the SDK is kept: not its text, headers or cause, which could hold the key or the request. No
 * `thinking` or sampling parameter is sent, as which of them a model takes differs; `max_tokens` covers whatever the model spends before its answer. No fallback to another model
 * is asked for: the prices in the settings are those of the one configured.
 */
export type TranslateSegment = { id: string; text: string }
export type TranslateRequest = { system: string; segments: TranslateSegment[]; locale: TargetLocale; maxOutputTokens: number }
export type TranslateAnswer = { segments: TranslateSegment[]; inputTokens: number; outputTokens: number }
export type TranslateClient = (request: TranslateRequest) => Promise<TranslateAnswer>

/**
 * `refused`: the service did not take the request and nothing was used. `not_configured`: the same, because of the key or the model. `unusable`: it answered and was paid, but the answer cannot be
 * used (cut off, declined, or not the ordered shape). `unknown`: whether anything was used is not known (time-out, lost connection, server error).
 */
export type TranslateFailureKind = 'refused' | 'not_configured' | 'unusable' | 'unknown'
export class TranslateFailure extends Error {
  override readonly name = 'TranslateFailure'
  constructor(readonly kind: TranslateFailureKind, readonly usage?: { inputTokens: number; outputTokens: number }) {
    super(`translation_${kind}`)
  }
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['segments'],
  properties: {
    segments: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'text'], properties: { id: { type: 'string' }, text: { type: 'string' } } } },
  },
}

const userContent = (request: TranslateRequest): string => JSON.stringify({ segments: request.segments.map(({ id, text }) => ({ id, text })) })

/** More than the request can be counted at: a token is at least one byte, and the service adds a little of its own for the ordered shape. */
export function inputTokensUpperBound(request: TranslateRequest): number {
  return Buffer.byteLength(request.system) + Buffer.byteLength(userContent(request)) + Buffer.byteLength(JSON.stringify(SCHEMA)) + 1000
}

/** The segments of the answer's text, or null where it is not the ordered shape. */
function segmentsOf(text: string): TranslateSegment[] | null {
  try {
    const segments = (JSON.parse(text) as { segments?: unknown }).segments
    if (!Array.isArray(segments)) return null
    return segments.every((entry) => typeof entry?.id === 'string' && typeof entry?.text === 'string') ? segments.map(({ id, text: translated }) => ({ id, text: translated })) : null
  } catch {
    return null
  }
}

const REFUSED = new Set([400, 409, 413, 422, 429, 529])
const CONFIGURATION = new Set([401, 403, 404])

/** `fetch`: the transport, for tests. */
export function createTranslateClient({ apiKey, model, timeoutMs, fetch }: { apiKey: string; model: string; timeoutMs: number; fetch?: typeof globalThis.fetch }): TranslateClient {
  // `authToken: null` and a silent logger: nothing but the configured key is sent, and nothing of a request is printed, whatever the environment says.
  const api = new Anthropic({ apiKey, authToken: null, maxRetries: 0, timeout: timeoutMs, logLevel: 'off', fetch })
  return async (request) => {
    let response: Anthropic.Message
    try {
      response = await api.messages.create({
        model,
        max_tokens: request.maxOutputTokens,
        system: request.system,
        output_config: { format: { type: 'json_schema', schema: SCHEMA } },
        messages: [{ role: 'user', content: userContent(request) }],
      }, { signal: AbortSignal.timeout(timeoutMs) })
    } catch (error) {
      const status = error instanceof Anthropic.APIError ? error.status : undefined
      throw new TranslateFailure(status === undefined ? 'unknown' : CONFIGURATION.has(status) ? 'not_configured' : REFUSED.has(status) ? 'refused' : 'unknown')
    }
    const used = response?.usage
    if (!used) throw new TranslateFailure('unknown')
    const usage = { inputTokens: used.input_tokens + (used.cache_read_input_tokens ?? 0) + (used.cache_creation_input_tokens ?? 0), outputTokens: used.output_tokens }
    const block = response.stop_reason === 'end_turn' ? response.content.find((part): part is Anthropic.TextBlock => part.type === 'text') : undefined
    const segments = block ? segmentsOf(block.text) : null
    if (!segments) throw new TranslateFailure('unusable', usage)
    return { segments, ...usage }
  }
}
