import type { PaymentProvider, PaymentState } from '@/lib/domain/cart/providers/payment'

/**
 * A stand-in payment provider for tests: it remembers one payment per checkout, as the contract has it, and records what it was asked. A notification
 * is its body as JSON with the header `x-fake-signature: good`.
 */
export function fakePaymentProvider(state: PaymentState = 'authorised') {
  type Payment = { state: PaymentState; amount: string; currency: string }
  const payments = new Map<string, Payment>()
  const fake = {
    id: 'fake',
    title: 'Fake payment',
    redirect: 'https://pay.example.invalid/hosted' as string,
    failing: null as Error | null,
    starts: [] as Parameters<PaymentProvider['start']>[0][],
    asked: [] as string[],
    calls: () => fake.starts.length + fake.asked.length,
    payments: () => payments.size,
    set: (reference: string, to: PaymentState, over: Partial<Payment> = {}) => { payments.set(reference, { ...payments.get(reference)!, state: to, ...over }) },
    start: async (request: Parameters<PaymentProvider['start']>[0]) => {
      fake.starts.push(request)
      if (fake.failing) throw fake.failing
      const reference = `fake_${request.checkoutId}`
      if (!payments.has(reference)) payments.set(reference, { state, amount: request.amount, currency: request.currency })
      const payment = payments.get(reference)!
      return { reference, ...payment, redirectUrl: payment.state === 'pending' ? fake.redirect : null }
    },
    status: async (reference: string) => {
      fake.asked.push(reference)
      if (fake.failing) throw fake.failing
      const payment = payments.get(reference)!
      return { ...payment, redirectUrl: payment.state === 'pending' ? fake.redirect : null }
    },
    capture: async (reference: string, amount: string) => ({ ok: true as const, amount, currency: payments.get(reference)?.currency ?? 'GBP' }),
    refund: async () => ({ ok: true }),
    verifyNotification: async ({ headers, rawBody }: { headers: Headers; rawBody: Uint8Array }) => {
      if (headers.get('x-fake-signature') !== 'good') return { ok: false as const }
      const { reference, state: to, amount, currency } = JSON.parse(new TextDecoder().decode(rawBody)) as { reference: string } & Payment
      return { ok: true as const, reference, state: to, amount, currency }
    },
  }
  return fake satisfies PaymentProvider
}
