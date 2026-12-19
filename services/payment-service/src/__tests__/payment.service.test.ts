import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { payments } from '../db/schema.js'
import { createFakeProcessor } from '../payments/fake.processor.js'
import {
  cleanDb,
  createTestApp,
  orderCancelledEvent,
  orderPlacedEvent,
  outboxEvents,
} from './helpers.js'

describe('paymentService.processOrderPlaced', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>

  beforeAll(async () => {
    ctx = await createTestApp()
  })

  afterEach(async () => {
    await cleanDb(ctx.db)
    ctx.stub.reset()
  })

  afterAll(async () => {
    await ctx.app.close()
    await ctx.pool.end()
  })

  async function findPayment(orderId: string) {
    const [row] = await ctx.db
      .select()
      .from(payments)
      .where(eq(payments.orderId, orderId))

    return row
  }

  async function insertPendingPayment(
    event: ReturnType<typeof orderPlacedEvent>,
  ) {
    const [row] = await ctx.db
      .insert(payments)
      .values({
        orderId: event.orderId,
        userId: event.userId,
        userEmail: event.email,
        amount: event.total,
      })
      .returning()

    return row
  }

  it('confirms the payment and enqueues payment.confirmed on success', async () => {
    const event = orderPlacedEvent()

    await ctx.app.paymentService.processOrderPlaced(event)

    const row = await findPayment(event.orderId)

    expect(row.status).toBe('confirmed')
    expect(row.amount).toBe(3000)
    expect(row.userId).toBe(event.userId)
    expect(row.userEmail).toBe(event.email)
    expect(row.provider).toBe('stripe')
    expect(row.providerPaymentId).toBe('pi_fake_1')
    expect(row.failureReason).toBeNull()

    expect(await outboxEvents(ctx.db)).toEqual([
      {
        topic: 'payment.confirmed',
        key: row.id,
        data: {
          orderId: event.orderId,
          paymentId: row.id,
          userId: event.userId,
          email: event.email,
          amount: 3000,
          provider: 'stripe',
        },
      },
    ])
  })

  it("calls the processor with amount, usd, the event's payment method, the order idempotency key and metadata", async () => {
    const event = orderPlacedEvent({ paymentMethodId: 'pm_card_mastercard' })

    await ctx.app.paymentService.processOrderPlaced(event)

    expect(ctx.stub.calls).toEqual([
      {
        amount: 3000,
        currency: 'usd',
        paymentMethod: 'pm_card_mastercard',
        idempotencyKey: `order-${event.orderId}`,
        metadata: { orderId: event.orderId, userId: event.userId },
      },
    ])
  })

  it('marks the payment failed and enqueues payment.failed on failure', async () => {
    ctx.stub.willReturn({
      success: false,
      reason: 'Your card was declined.',
      providerPaymentId: 'pi_declined',
    })
    const event = orderPlacedEvent()

    await ctx.app.paymentService.processOrderPlaced(event)

    const row = await findPayment(event.orderId)

    expect(row.status).toBe('failed')
    expect(row.failureReason).toBe('Your card was declined.')
    expect(row.providerPaymentId).toBe('pi_declined')

    expect(await outboxEvents(ctx.db)).toEqual([
      {
        topic: 'payment.failed',
        key: row.id,
        data: {
          orderId: event.orderId,
          paymentId: row.id,
          userId: event.userId,
          email: event.email,
          reason: 'Your card was declined.',
        },
      },
    ])
  })

  it('enqueues no second event and does not charge again on a terminal redelivery', async () => {
    const event = orderPlacedEvent()

    await ctx.app.paymentService.processOrderPlaced(event)
    const first = await outboxEvents(ctx.db)

    ctx.stub.willReturn({ success: false, reason: 'should not be used' })
    await ctx.app.paymentService.processOrderPlaced(event)

    expect(ctx.stub.calls).toHaveLength(1)
    expect(await outboxEvents(ctx.db)).toEqual(first)
    expect((await findPayment(event.orderId)).status).toBe('confirmed')
  })

  it('enqueues nothing when another consumer already finished the payment', async () => {
    const event = orderPlacedEvent()
    const leftover = await insertPendingPayment(event)

    const original = ctx.stub.processor.processPayment

    ctx.stub.processor.processPayment = async () => {
      await ctx.db
        .update(payments)
        .set({ status: 'failed', failureReason: 'other consumer' })
        .where(eq(payments.id, leftover.id))

      return { success: true, providerPaymentId: 'pi_late' }
    }

    try {
      await ctx.app.paymentService.processOrderPlaced(event)
    } finally {
      ctx.stub.processor.processPayment = original
    }

    expect(await outboxEvents(ctx.db)).toEqual([])
    expect((await findPayment(event.orderId)).failureReason).toBe(
      'other consumer',
    )
  })

  it('reprocesses a pending row left over by a crash', async () => {
    const event = orderPlacedEvent()
    const leftover = await insertPendingPayment(event)

    await ctx.app.paymentService.processOrderPlaced(event)

    const row = await findPayment(event.orderId)

    expect(row.id).toBe(leftover.id)
    expect(row.status).toBe('confirmed')
    expect(ctx.stub.calls).toHaveLength(1)
    expect(await outboxEvents(ctx.db)).toHaveLength(1)
  })
})

describe('paymentService.processOrderCancelled', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>

  beforeAll(async () => {
    ctx = await createTestApp()
  })

  afterEach(async () => {
    await cleanDb(ctx.db)
    ctx.stub.reset()
  })

  afterAll(async () => {
    await ctx.app.close()
    await ctx.pool.end()
  })

  async function findPayment(orderId: string) {
    const [row] = await ctx.db
      .select()
      .from(payments)
      .where(eq(payments.orderId, orderId))

    return row
  }

  function cancelDuringCharge(event: ReturnType<typeof orderPlacedEvent>) {
    const original = ctx.stub.processor.processPayment

    ctx.stub.processor.processPayment = async (input) => {
      ctx.stub.processor.processPayment = original
      await ctx.app.paymentService.processOrderCancelled(
        orderCancelledEvent(event),
      )

      return original(input)
    }
  }

  it('an order cancelled before payment.confirmed arrives ends with its payment refunded', async () => {
    const event = orderPlacedEvent()

    cancelDuringCharge(event)
    await ctx.app.paymentService.processOrderPlaced(event)

    expect(await findPayment(event.orderId)).toMatchObject({
      status: 'refunded',
      provider: 'stripe',
      providerPaymentId: 'pi_fake_1',
      providerRefundId: 're_fake_1',
    })
    expect(ctx.stub.refundCalls).toEqual([
      {
        providerPaymentId: 'pi_fake_1',
        idempotencyKey: `refund-order-${event.orderId}`,
      },
    ])
    expect(await outboxEvents(ctx.db)).toEqual([])
  })

  it('ends cancelled, not failed, when the charge in flight is declined', async () => {
    const event = orderPlacedEvent()

    ctx.stub.willReturn({
      success: false,
      reason: 'Your card was declined.',
      providerPaymentId: 'pi_declined',
    })
    cancelDuringCharge(event)
    await ctx.app.paymentService.processOrderPlaced(event)

    expect(await findPayment(event.orderId)).toMatchObject({
      status: 'cancelled',
      providerPaymentId: 'pi_declined',
      failureReason: 'Your card was declined.',
    })
    expect(ctx.stub.refundCalls).toEqual([])
    expect(await outboxEvents(ctx.db)).toEqual([])
  })

  it('never charges an order cancelled before order.placed arrives', async () => {
    const event = orderPlacedEvent()

    await ctx.app.paymentService.processOrderCancelled(
      orderCancelledEvent(event),
    )
    await ctx.app.paymentService.processOrderPlaced(event)

    expect(await findPayment(event.orderId)).toMatchObject({
      status: 'cancelled',
      userId: event.userId,
      amount: null,
    })
    expect(ctx.stub.calls).toEqual([])
    expect(ctx.stub.refundCalls).toEqual([])
    expect(await outboxEvents(ctx.db)).toEqual([])
  })

  it('refunds a confirmed payment when its order is cancelled', async () => {
    const event = orderPlacedEvent()

    await ctx.app.paymentService.processOrderPlaced(event)
    const confirmedEvents = await outboxEvents(ctx.db)

    await ctx.app.paymentService.processOrderCancelled(
      orderCancelledEvent(event),
    )

    expect(await findPayment(event.orderId)).toMatchObject({
      status: 'refunded',
      providerPaymentId: 'pi_fake_1',
      providerRefundId: 're_fake_1',
    })
    expect(ctx.stub.refundCalls).toEqual([
      {
        providerPaymentId: 'pi_fake_1',
        idempotencyKey: `refund-order-${event.orderId}`,
      },
    ])
    expect(await outboxEvents(ctx.db)).toEqual(confirmedEvents)
  })

  it('leaves a failed payment untouched', async () => {
    const event = orderPlacedEvent()

    ctx.stub.willReturn({ success: false, reason: 'Your card was declined.' })
    await ctx.app.paymentService.processOrderPlaced(event)
    const before = await findPayment(event.orderId)

    await ctx.app.paymentService.processOrderCancelled(
      orderCancelledEvent(event),
    )

    expect(await findPayment(event.orderId)).toEqual(before)
    expect(ctx.stub.refundCalls).toEqual([])
  })

  it('refunds only once when the cancellation is redelivered', async () => {
    const event = orderPlacedEvent()

    await ctx.app.paymentService.processOrderPlaced(event)
    await ctx.app.paymentService.processOrderCancelled(
      orderCancelledEvent(event),
    )
    await ctx.app.paymentService.processOrderCancelled(
      orderCancelledEvent(event),
    )

    expect(ctx.stub.refundCalls).toHaveLength(1)
    expect((await findPayment(event.orderId)).status).toBe('refunded')
  })

  it('charges again with the same key and refunds when order.placed is redelivered after a cancel', async () => {
    const event = orderPlacedEvent()

    await ctx.db.insert(payments).values({
      orderId: event.orderId,
      userId: event.userId,
      userEmail: event.email,
      amount: event.total,
      status: 'cancelling',
    })

    await ctx.app.paymentService.processOrderPlaced(event)

    expect(ctx.stub.calls).toEqual([
      expect.objectContaining({ idempotencyKey: `order-${event.orderId}` }),
    ])
    expect((await findPayment(event.orderId)).status).toBe('refunded')
    expect(await outboxEvents(ctx.db)).toEqual([])
  })

  it('marks the payment refund_failed when the processor rejects the refund', async () => {
    const event = orderPlacedEvent()

    await ctx.app.paymentService.processOrderPlaced(event)
    ctx.stub.willRefund({ success: false, reason: 'charge disputed' })

    await ctx.app.paymentService.processOrderCancelled(
      orderCancelledEvent(event),
    )

    expect(await findPayment(event.orderId)).toMatchObject({
      status: 'refund_failed',
      failureReason: 'charge disputed',
    })
  })

  it('rethrows and keeps the payment confirmed when the refund call throws, so the event is retried', async () => {
    const event = orderPlacedEvent()

    await ctx.app.paymentService.processOrderPlaced(event)

    const original = ctx.stub.processor.refund

    ctx.stub.processor.refund = async () => {
      throw new Error('stripe unreachable')
    }

    try {
      await expect(
        ctx.app.paymentService.processOrderCancelled(
          orderCancelledEvent(event),
        ),
      ).rejects.toThrow('stripe unreachable')
    } finally {
      ctx.stub.processor.refund = original
    }

    expect((await findPayment(event.orderId)).status).toBe('confirmed')

    await ctx.app.paymentService.processOrderCancelled(
      orderCancelledEvent(event),
    )

    expect((await findPayment(event.orderId)).status).toBe('refunded')
  })
})

describe('paymentService.processOrderPlaced with the fake processor', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>

  beforeAll(async () => {
    ctx = await createTestApp({
      processor: createFakeProcessor({ failureRate: 1 }),
    })
  })

  afterEach(async () => {
    await cleanDb(ctx.db)
  })

  afterAll(async () => {
    await ctx.app.close()
    await ctx.pool.end()
  })

  it('fails the payment as provider fake and enqueues payment.failed at failure rate 1', async () => {
    const event = orderPlacedEvent()

    await ctx.app.paymentService.processOrderPlaced(event)

    const [row] = await ctx.db
      .select()
      .from(payments)
      .where(eq(payments.orderId, event.orderId))

    expect(row).toMatchObject({
      status: 'failed',
      provider: 'fake',
      providerPaymentId: `fake_${event.orderId}`,
      failureReason: 'fake decline',
    })

    expect(await outboxEvents(ctx.db, 'payment.failed')).toEqual([
      {
        topic: 'payment.failed',
        key: row.id,
        data: {
          orderId: event.orderId,
          paymentId: row.id,
          userId: event.userId,
          email: event.email,
          reason: 'fake decline',
        },
      },
    ])
  })
})
