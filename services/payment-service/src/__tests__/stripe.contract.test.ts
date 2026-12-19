import { randomUUID } from 'node:crypto'
import Stripe from 'stripe'
import { describe, expect, it } from 'vitest'
import { createStripeProcessor } from '../payments/stripe.processor.js'

// Hits the real Stripe test API. Runs only when STRIPE_SECRET_KEY is exported
// in the shell (vitest does not load .env), so CI skips it.
const key = process.env.STRIPE_SECRET_KEY

describe.skipIf(!key)('stripe processor (contract, test mode)', () => {
  // Built per call: describe bodies run at collection even when skipped
  function createProcessor() {
    return createStripeProcessor({
      stripe: new Stripe(key!, { maxNetworkRetries: 2 }),
      log: { error: () => {}, warn: () => {} },
    })
  }

  function input(paymentMethod: string) {
    const orderId = randomUUID()

    return {
      amount: 1234,
      currency: 'usd',
      paymentMethod,
      idempotencyKey: `order-${orderId}` as const,
      metadata: { orderId },
    }
  }

  it('charges pm_card_visa successfully', async () => {
    const result = await createProcessor().processPayment(input('pm_card_visa'))

    expect(result.success).toBe(true)
    expect(result.providerPaymentId).toMatch(/^pi_/)
  })

  it('maps pm_card_chargeDeclined to a decline', async () => {
    const result = await createProcessor().processPayment(
      input('pm_card_chargeDeclined'),
    )

    expect(result.success).toBe(false)

    if (!result.success) {
      expect(result.reason).toMatch(/declined/i)
      expect(result.providerPaymentId).toMatch(/^pi_/)
    }
  })

  it('cancels the intent of a card that requires 3DS and maps it to failure', async () => {
    const result = await createProcessor().processPayment(
      input('pm_card_authenticationRequired'),
    )

    expect(result).toMatchObject({
      success: false,
      reason: 'authentication required',
    })

    const intent = await new Stripe(key!).paymentIntents.retrieve(
      result.providerPaymentId!,
    )

    expect(intent.status).toBe('canceled')
  })

  it('maps an unknown payment method to invalid payment method', async () => {
    const result = await createProcessor().processPayment(
      input('pm_does_not_exist'),
    )

    expect(result).toEqual({ success: false, reason: 'invalid payment method' })
  })

  it('returns the same PaymentIntent for the same idempotency key', async () => {
    const processor = createProcessor()
    const sameInput = input('pm_card_visa')

    const first = await processor.processPayment(sameInput)
    const second = await processor.processPayment(sameInput)

    expect(first.success).toBe(true)
    expect(second.providerPaymentId).toBe(first.providerPaymentId)
  })

  it('refunds a charge, and replays the refund for the same idempotency key', async () => {
    const processor = createProcessor()
    const charge = input('pm_card_visa')
    const result = await processor.processPayment(charge)

    expect(result.success).toBe(true)

    const refundInput = {
      providerPaymentId: result.providerPaymentId!,
      idempotencyKey: `refund-${charge.idempotencyKey}` as const,
    }

    const first = await processor.refund(refundInput)
    const second = await processor.refund(refundInput)

    expect(first).toMatchObject({
      success: true,
      providerRefundId: expect.stringMatching(/^re_/),
    })
    expect(second).toEqual(first)
  })
})
