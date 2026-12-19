import { type EventData, Topics } from '@ecommerce/events'
import { enqueue, type OutboxDb } from '@ecommerce/events/outbox'
import type { Logger } from '@ecommerce/logger'
import { and, eq, type SQL } from 'drizzle-orm'
import type { Db } from '../db/index.js'
import { type Payment, payments } from '../db/schema.js'
import { PaymentNotFound } from '../errors/index.js'
import type {
  IPaymentProcessor,
  PaymentResult,
  RefundResult,
} from '../payments/payment-processor.js'

const CURRENCY = 'usd'

type OrderPlaced = EventData<typeof Topics.ORDER_PLACED>

type OrderCancelled = Pick<
  EventData<typeof Topics.ORDER_STATUS_CHANGED>,
  'orderId' | 'userId' | 'email'
>

type PaymentStatus = Payment['status']

type RefundableStatus = Extract<PaymentStatus, 'confirmed' | 'cancelling'>

type PaymentUpdate = Partial<typeof payments.$inferInsert>

interface IDeps {
  db: Db
  processor: IPaymentProcessor
  log: Pick<Logger, 'error'>
}

// Maps what the provider returned to the columns of the terminal row.
function toOutcomeUpdate(providerResult: PaymentResult) {
  return providerResult.success
    ? {
        status: 'confirmed' as const,
        providerPaymentId: providerResult.providerPaymentId,
        failureReason: null,
      }
    : {
        status: 'failed' as const,
        providerPaymentId: providerResult.providerPaymentId ?? null,
        failureReason: providerResult.reason,
      }
}

function toRefundUpdate(refundResult: RefundResult) {
  return refundResult.success
    ? {
        status: 'refunded' as const,
        providerRefundId: refundResult.providerRefundId ?? null,
      }
    : { status: 'refund_failed' as const, failureReason: refundResult.reason }
}

export function createPaymentService(deps: IDeps) {
  const { db, processor, log } = deps

  async function transition(
    paymentId: string,
    from: PaymentStatus,
    update: PaymentUpdate,
    executor: Pick<Db, 'update'> = db,
  ) {
    const [row] = await executor
      .update(payments)
      .set(update)
      .where(and(eq(payments.id, paymentId), eq(payments.status, from)))
      .returning()

    return row
  }

  async function selectPayment(where: SQL) {
    const [payment] = await db.select().from(payments).where(where)

    return payment
  }

  async function findByOrderId(orderId: string) {
    const payment = await selectPayment(eq(payments.orderId, orderId))
    if (!payment) throw new PaymentNotFound()

    return payment
  }

  async function enqueueOutcome(
    tx: OutboxDb,
    payment: Payment,
    amount: number,
  ) {
    const base = {
      orderId: payment.orderId,
      paymentId: payment.id,
      userId: payment.userId,
      email: payment.userEmail,
    }

    if (payment.status === 'confirmed') {
      await enqueue(
        tx,
        Topics.PAYMENT_CONFIRMED,
        {
          ...base,
          amount,
          provider: payment.provider ?? processor.name,
        },
        { key: payment.id },
      )
    } else if (payment.status === 'failed') {
      await enqueue(
        tx,
        Topics.PAYMENT_FAILED,
        { ...base, reason: payment.failureReason ?? 'unknown' },
        { key: payment.id },
      )
    }
  }

  async function refund(
    payment: Payment,
    from: RefundableStatus,
    providerPaymentId: string,
  ) {
    const refundResult = await processor.refund({
      providerPaymentId,
      idempotencyKey: `refund-order-${payment.orderId}`,
    })

    if (!refundResult.success) {
      log.error(
        { orderId: payment.orderId, reason: refundResult.reason },
        'Refund of a cancelled order refused; needs manual follow-up',
      )
    }

    await transition(payment.id, from, {
      ...toRefundUpdate(refundResult),
      provider: processor.name,
      providerPaymentId,
    })
  }

  // The order was cancelled while this charge ran: undo it instead of reporting it.
  async function settleCancelling(
    payment: Payment,
    providerResult: PaymentResult,
  ) {
    if (providerResult.success) {
      await refund(payment, 'cancelling', providerResult.providerPaymentId)

      return
    }

    await transition(payment.id, 'cancelling', {
      status: 'cancelled',
      provider: processor.name,
      providerPaymentId: providerResult.providerPaymentId ?? null,
      failureReason: providerResult.reason,
    })
  }

  async function processOrderPlaced(event: OrderPlaced) {
    const [inserted] = await db
      .insert(payments)
      .values({
        userId: event.userId,
        userEmail: event.email,
        orderId: event.orderId,
        amount: event.total,
      })
      .onConflictDoNothing({ target: payments.orderId })
      .returning()

    const payment =
      inserted ?? (await selectPayment(eq(payments.orderId, event.orderId)))

    // Any other status is settled. A cancelling row left by a crash is charged
    // again to learn the outcome: the idempotency key replays the first charge.
    if (payment.status !== 'pending' && payment.status !== 'cancelling') return

    const providerResult = await processor.processPayment({
      amount: event.total,
      currency: CURRENCY,
      paymentMethod: event.paymentMethodId,
      idempotencyKey: `order-${payment.orderId}`,
      metadata: { orderId: payment.orderId, userId: payment.userId },
    })

    const updated = await db.transaction(async (tx) => {
      const row = await transition(
        payment.id,
        'pending',
        { ...toOutcomeUpdate(providerResult), provider: processor.name },
        tx,
      )

      if (row) await enqueueOutcome(tx, row, event.total)

      return row
    })

    if (updated) return

    // 0 rows updated: either cancelled meanwhile, or another consumer finished first and enqueued its outcome.
    const current = await selectPayment(eq(payments.id, payment.id))

    if (current.status === 'cancelling') {
      await settleCancelling(current, providerResult)
    }
  }

  async function processOrderCancelled(event: OrderCancelled) {
    const [recorded] = await db
      .insert(payments)
      .values({
        orderId: event.orderId,
        userId: event.userId,
        userEmail: event.email,
        status: 'cancelled',
      })
      .onConflictDoNothing({ target: payments.orderId })
      .returning()

    // order.placed has not arrived yet: it will find the row cancelled and never charge.
    if (recorded) return

    const [cancelling] = await db
      .update(payments)
      .set({ status: 'cancelling' })
      .where(
        and(
          eq(payments.orderId, event.orderId),
          eq(payments.status, 'pending'),
        ),
      )
      .returning()

    // The order.placed consumer charging it settles it when the charge returns.
    if (cancelling) return

    const payment = await selectPayment(eq(payments.orderId, event.orderId))

    if (payment.status === 'confirmed' && payment.providerPaymentId) {
      await refund(payment, 'confirmed', payment.providerPaymentId)
    }
  }

  return { processOrderPlaced, processOrderCancelled, findByOrderId }
}

export type PaymentService = ReturnType<typeof createPaymentService>
