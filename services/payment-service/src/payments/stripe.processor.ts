import type { Logger } from '@ecommerce/logger'
import Stripe from 'stripe'
import type {
  IPaymentProcessor,
  IProcessPaymentInput,
  IRefundInput,
  PaymentResult,
  RefundResult,
} from './payment-processor.js'

const REFUND_FAILED_STATUSES = new Set(['failed', 'canceled'])

function isTransient(err: unknown) {
  return (
    err instanceof Stripe.errors.StripeConnectionError ||
    err instanceof Stripe.errors.StripeAPIError ||
    err instanceof Stripe.errors.StripeRateLimitError
  )
}

interface IStripeProcessorOptions {
  stripe: Pick<Stripe, 'paymentIntents' | 'refunds'>
  log: Pick<Logger, 'error' | 'warn'>
}

export function createStripeProcessor(
  opts: IStripeProcessorOptions,
): IPaymentProcessor {
  const { stripe, log } = opts

  function createIntent(input: IProcessPaymentInput) {
    return stripe.paymentIntents.create(
      {
        amount: input.amount,
        currency: input.currency,
        confirm: true,
        payment_method: input.paymentMethod,
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        metadata: input.metadata,
      },
      { idempotencyKey: input.idempotencyKey },
    )
  }

  async function cancelIntent(id: string) {
    try {
      await stripe.paymentIntents.cancel(id)
    } catch (err) {
      log.warn(
        { err, paymentIntentId: id },
        'stripe payment intent cancel failed',
      )
    }
  }

  async function processPayment(
    input: IProcessPaymentInput,
  ): Promise<PaymentResult> {
    try {
      const intent = await createIntent(input)

      if (intent.status === 'succeeded') {
        return { success: true, providerPaymentId: intent.id }
      }

      // Payment runs from order.placed, so the shopper is gone and cannot complete 3DS.
      if (intent.status === 'requires_action') {
        await cancelIntent(intent.id)

        return {
          success: false,
          reason: 'authentication required',
          providerPaymentId: intent.id,
        }
      }

      return {
        success: false,
        reason: `unexpected status: ${intent.status}`,
        providerPaymentId: intent.id,
      }
    } catch (err) {
      if (err instanceof Stripe.errors.StripeCardError) {
        return {
          success: false,
          reason: err.message,
          providerPaymentId: err.payment_intent?.id,
        }
      }

      if (
        err instanceof Stripe.errors.StripeInvalidRequestError &&
        err.param === 'payment_method'
      ) {
        log.warn(err, 'invalid payment method')

        return { success: false, reason: 'invalid payment method' }
      }

      log.error(err, 'stripe payment failed')

      return { success: false, reason: 'payment provider error' }
    }
  }

  async function refund(input: IRefundInput): Promise<RefundResult> {
    try {
      const created = await stripe.refunds.create(
        {
          payment_intent: input.providerPaymentId,
          reason: 'requested_by_customer',
        },
        { idempotencyKey: input.idempotencyKey },
      )

      if (created.status && REFUND_FAILED_STATUSES.has(created.status)) {
        return { success: false, reason: `refund ${created.status}` }
      }

      return { success: true, providerRefundId: created.id }
    } catch (err) {
      // Past the 24h idempotency window, a retried refund finds the charge already refunded.
      if (
        err instanceof Stripe.errors.StripeInvalidRequestError &&
        err.code === 'charge_already_refunded'
      ) {
        return { success: true }
      }

      if (isTransient(err) || !(err instanceof Stripe.errors.StripeError)) {
        throw err
      }

      return { success: false, reason: err.message }
    }
  }

  return { name: 'stripe', processPayment, refund }
}
