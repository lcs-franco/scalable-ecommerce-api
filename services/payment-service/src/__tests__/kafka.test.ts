import { createProducer, Topics } from '@ecommerce/events'
import { createOutboxRelay } from '@ecommerce/events/outbox'
import {
  collectEvents,
  createTestConsumer,
  testKafka,
} from '@ecommerce/events/testing'
import { createLogger } from '@ecommerce/logger'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { eq } from 'drizzle-orm'
import { payments } from '../db/schema.js'
import { setupConsumers } from '../kafka/consumers.js'
import {
  cleanDb,
  createTestApp,
  orderCancelledEvent,
  orderPlacedEvent,
} from './helpers.js'

const WAIT = { timeout: 10_000 }

describe('payment-service on the broker', () => {
  const kafka = testKafka()
  const producer = createProducer(kafka)
  let ctx: Awaited<ReturnType<typeof createTestApp>>
  let consumer: Awaited<ReturnType<typeof createTestConsumer>>
  let relay: ReturnType<typeof createOutboxRelay>
  const log = createLogger({ service: 'payment-service', level: 'silent' })

  beforeAll(async () => {
    await producer.connect()
    ctx = await createTestApp()
    relay = createOutboxRelay({ db: ctx.db, producer, log, intervalMs: 100 })
    relay.start()
    consumer = await createTestConsumer(kafka)
    await setupConsumers({
      consumer,
      paymentService: ctx.app.paymentService,
      log,
    })
  })

  afterEach(async () => {
    await cleanDb(ctx.db)
    ctx.stub.reset()
  })

  async function paymentStatus(orderId: string) {
    const [row] = await ctx.db
      .select()
      .from(payments)
      .where(eq(payments.orderId, orderId))

    return row?.status
  }

  afterAll(async () => {
    await relay.stop()
    await consumer.disconnect()
    await producer.disconnect()
    await ctx.app.close()
    await ctx.pool.end()
  })

  it('publishes payment.confirmed when the processor succeeds', async () => {
    const confirmed = await collectEvents(kafka, Topics.PAYMENT_CONFIRMED)

    ctx.stub.willReturn({ success: true, providerPaymentId: 'pi_ok' })
    const event = orderPlacedEvent()

    await producer.publish(Topics.ORDER_PLACED, event)

    await vi.waitFor(
      () =>
        expect(
          confirmed.events.find((e) => e.orderId === event.orderId),
        ).toMatchObject({ userId: event.userId, amount: event.total }),
      WAIT,
    )
    await confirmed.stop()
  })

  it('publishes payment.failed when the processor declines', async () => {
    const failed = await collectEvents(kafka, Topics.PAYMENT_FAILED)

    ctx.stub.willReturn({ success: false, reason: 'Your card was declined.' })
    const event = orderPlacedEvent()

    await producer.publish(Topics.ORDER_PLACED, event)

    await vi.waitFor(
      () =>
        expect(
          failed.events.find((e) => e.orderId === event.orderId),
        ).toMatchObject({ reason: 'Your card was declined.' }),
      WAIT,
    )
    await failed.stop()
  })

  it('refunds the payment of an order cancelled on order.status-changed', async () => {
    const event = orderPlacedEvent()

    await producer.publish(Topics.ORDER_PLACED, event)
    await vi.waitFor(
      async () => expect(await paymentStatus(event.orderId)).toBe('confirmed'),
      WAIT,
    )

    await producer.publish(
      Topics.ORDER_STATUS_CHANGED,
      orderCancelledEvent(event),
    )

    await vi.waitFor(
      async () => expect(await paymentStatus(event.orderId)).toBe('refunded'),
      WAIT,
    )
  })

  it('ignores order.status-changed for statuses other than cancelled', async () => {
    const event = orderPlacedEvent()

    await producer.publish(Topics.ORDER_STATUS_CHANGED, {
      ...orderCancelledEvent(event),
      status: 'shipped',
    })
    await producer.publish(Topics.ORDER_PLACED, event)

    await vi.waitFor(
      async () => expect(await paymentStatus(event.orderId)).toBe('confirmed'),
      WAIT,
    )
    expect(ctx.stub.refundCalls).toEqual([])
  })
})
