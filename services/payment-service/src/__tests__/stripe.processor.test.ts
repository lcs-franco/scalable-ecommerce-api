import Stripe from 'stripe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStripeProcessor } from '../payments/stripe.processor.js'

const INPUT = {
  amount: 3000,
  currency: 'usd',
  paymentMethod: 'pm_card_mastercard',
  idempotencyKey: 'order-11111111-1111-1111-1111-111111111111' as const,
  metadata: {
    orderId: '11111111-1111-1111-1111-111111111111',
    userId: '00000000-0000-0000-0000-000000000002',
  },
}

describe('createStripeProcessor', () => {
  const create = vi.fn()
  const cancel = vi.fn()
  const createRefund = vi.fn()
  const log = { error: vi.fn(), warn: vi.fn() }
  const processor = createStripeProcessor({
    stripe: {
      paymentIntents: { create, cancel },
      refunds: { create: createRefund },
    } as unknown as Pick<Stripe, 'paymentIntents' | 'refunds'>,
    log,
  })

  beforeEach(() => {
    create.mockReset()
    cancel.mockReset()
    createRefund.mockReset()
    log.error.mockReset()
    log.warn.mockReset()
  })

  it('is named stripe', () => {
    expect(processor.name).toBe('stripe')
  })

  it("creates a confirmed intent with the input's payment method, metadata and idempotency key", async () => {
    create.mockResolvedValue({ id: 'pi_ok', status: 'succeeded' })

    await processor.processPayment(INPUT)

    expect(create).toHaveBeenCalledWith(
      {
        amount: 3000,
        currency: 'usd',
        confirm: true,
        payment_method: 'pm_card_mastercard',
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        metadata: INPUT.metadata,
      },
      { idempotencyKey: INPUT.idempotencyKey },
    )
  })

  it('maps a succeeded intent to success', async () => {
    create.mockResolvedValue({ id: 'pi_ok', status: 'succeeded' })

    await expect(processor.processPayment(INPUT)).resolves.toEqual({
      success: true,
      providerPaymentId: 'pi_ok',
    })
  })

  it('cancels an intent that requires authentication and maps it to failure', async () => {
    create.mockResolvedValue({ id: 'pi_3ds', status: 'requires_action' })
    cancel.mockResolvedValue({ id: 'pi_3ds', status: 'canceled' })

    await expect(processor.processPayment(INPUT)).resolves.toEqual({
      success: false,
      reason: 'authentication required',
      providerPaymentId: 'pi_3ds',
    })
    expect(cancel).toHaveBeenCalledWith('pi_3ds')
  })

  it('still maps a 3DS intent to failure and warns when cancelling it fails', async () => {
    const err = new Stripe.errors.StripeConnectionError({
      type: 'api_error',
      message: 'socket hang up',
    })

    create.mockResolvedValue({ id: 'pi_3ds', status: 'requires_action' })
    cancel.mockRejectedValue(err)

    await expect(processor.processPayment(INPUT)).resolves.toEqual({
      success: false,
      reason: 'authentication required',
      providerPaymentId: 'pi_3ds',
    })
    expect(log.warn).toHaveBeenCalledWith(
      { err, paymentIntentId: 'pi_3ds' },
      expect.any(String),
    )
    expect(log.error).not.toHaveBeenCalled()
  })

  it('maps any other intent status to failure with the intent id', async () => {
    create.mockResolvedValue({ id: 'pi_wait', status: 'processing' })

    await expect(processor.processPayment(INPUT)).resolves.toEqual({
      success: false,
      reason: 'unexpected status: processing',
      providerPaymentId: 'pi_wait',
    })
    expect(cancel).not.toHaveBeenCalled()
  })

  it('maps a StripeCardError to failure with its message and intent id', async () => {
    create.mockRejectedValue(
      new Stripe.errors.StripeCardError({
        type: 'card_error',
        message: 'Your card was declined.',
        payment_intent: { id: 'pi_declined' } as Stripe.PaymentIntent,
      }),
    )

    await expect(processor.processPayment(INPUT)).resolves.toEqual({
      success: false,
      reason: 'Your card was declined.',
      providerPaymentId: 'pi_declined',
    })
  })

  it('maps a StripeCardError without an intent to failure without an id', async () => {
    create.mockRejectedValue(
      new Stripe.errors.StripeCardError({
        type: 'card_error',
        message: 'Your card was declined.',
      }),
    )

    const result = await processor.processPayment(INPUT)

    expect(result).toEqual({
      success: false,
      reason: 'Your card was declined.',
    })
  })

  it('maps an invalid payment method to failure and logs a warning', async () => {
    const err = new Stripe.errors.StripeInvalidRequestError({
      type: 'invalid_request_error',
      code: 'resource_missing',
      param: 'payment_method',
      message: "No such PaymentMethod: 'pm_nope'",
    })

    create.mockRejectedValue(err)

    await expect(processor.processPayment(INPUT)).resolves.toEqual({
      success: false,
      reason: 'invalid payment method',
    })
    expect(log.warn).toHaveBeenCalledOnce()
    expect(log.warn.mock.calls[0]).toContain(err)
    expect(log.error).not.toHaveBeenCalled()
  })

  it('maps an invalid request on another param to a generic failure', async () => {
    create.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        param: 'currency',
        message: 'Invalid currency',
      }),
    )

    await expect(processor.processPayment(INPUT)).resolves.toEqual({
      success: false,
      reason: 'payment provider error',
    })
    expect(log.error).toHaveBeenCalledOnce()
  })

  it('maps any other error to a generic failure and logs the details', async () => {
    const err = new Stripe.errors.StripeConnectionError({
      type: 'api_error',
      message: 'socket hang up',
    })

    create.mockRejectedValue(err)

    await expect(processor.processPayment(INPUT)).resolves.toEqual({
      success: false,
      reason: 'payment provider error',
    })
    expect(log.error).toHaveBeenCalledOnce()
    expect(log.error.mock.calls[0]).toContain(err)
  })

  describe('refund', () => {
    const REFUND_INPUT = {
      providerPaymentId: 'pi_ok',
      idempotencyKey:
        'refund-order-11111111-1111-1111-1111-111111111111' as const,
    }

    it('refunds the whole payment intent with the idempotency key', async () => {
      createRefund.mockResolvedValue({ id: 're_1', status: 'succeeded' })

      await expect(processor.refund(REFUND_INPUT)).resolves.toEqual({
        success: true,
        providerRefundId: 're_1',
      })
      expect(createRefund).toHaveBeenCalledWith(
        { payment_intent: 'pi_ok', reason: 'requested_by_customer' },
        { idempotencyKey: REFUND_INPUT.idempotencyKey },
      )
    })

    it('counts a pending refund as accepted', async () => {
      createRefund.mockResolvedValue({ id: 're_1', status: 'pending' })

      await expect(processor.refund(REFUND_INPUT)).resolves.toEqual({
        success: true,
        providerRefundId: 're_1',
      })
    })

    it.each(['failed', 'canceled'])(
      'maps a %s refund to failure',
      async (status) => {
        createRefund.mockResolvedValue({ id: 're_1', status })

        await expect(processor.refund(REFUND_INPUT)).resolves.toEqual({
          success: false,
          reason: `refund ${status}`,
        })
      },
    )

    it('counts a charge that is already refunded as refunded', async () => {
      createRefund.mockRejectedValue(
        new Stripe.errors.StripeInvalidRequestError({
          type: 'invalid_request_error',
          code: 'charge_already_refunded',
          message: 'Charge ch_1 has already been refunded.',
        }),
      )

      await expect(processor.refund(REFUND_INPUT)).resolves.toEqual({
        success: true,
      })
    })

    it('maps any other request Stripe refuses to failure with its message', async () => {
      createRefund.mockRejectedValue(
        new Stripe.errors.StripeInvalidRequestError({
          type: 'invalid_request_error',
          code: 'charge_disputed',
          message: 'Charge ch_1 has been charged back.',
        }),
      )

      await expect(processor.refund(REFUND_INPUT)).resolves.toEqual({
        success: false,
        reason: 'Charge ch_1 has been charged back.',
      })
    })

    it.each([
      new Stripe.errors.StripeConnectionError({
        type: 'api_error',
        message: 'socket hang up',
      }),
      new Stripe.errors.StripeAPIError({
        type: 'api_error',
        message: 'internal error',
      }),
      new Stripe.errors.StripeRateLimitError({
        type: 'rate_limit_error',
        message: 'too many requests',
      }),
    ])(
      'rethrows a transient $constructor.name so the refund is retried',
      async (err) => {
        createRefund.mockRejectedValue(err)

        await expect(processor.refund(REFUND_INPUT)).rejects.toBe(err)
      },
    )
  })
})
