import { createDb } from '@ecommerce/db'
import type { TopicName } from '@ecommerce/events'
import { createLogger } from '@ecommerce/logger'
import { asc, eq, sql } from 'drizzle-orm'
import { buildApp } from '../app.js'
import type {
  IPaymentProcessor,
  IRefundInput,
  PaymentResult,
  RefundResult,
} from '../payments/payment-processor.js'
import type { Db } from '../db/index.js'
import * as schema from '../db/schema.js'

process.env.JWT_SECRET ??= 'test-secret-must-be-at-least-32-chars!'

const TEST_DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://ecommerce:ecommerce_dev@localhost:5432/payment_db'

export const ADMIN_ID = '00000000-0000-0000-0000-000000000001'
export const DEFAULT_USER_ID = '00000000-0000-0000-0000-000000000002'
export const DEFAULT_USER_EMAIL = 'user@test.com'
export const OTHER_USER_ID = '00000000-0000-0000-0000-000000000003'

export function stubProcessor() {
  const calls: Parameters<IPaymentProcessor['processPayment']>[0][] = []
  const refundCalls: IRefundInput[] = []
  let next: PaymentResult = { success: true, providerPaymentId: 'pi_fake_1' }
  let nextRefund: RefundResult = {
    success: true,
    providerRefundId: 're_fake_1',
  }

  const processor: IPaymentProcessor = {
    name: 'stripe',
    processPayment: async (input) => {
      calls.push(input)

      return next
    },
    refund: async (input) => {
      refundCalls.push(input)

      return nextRefund
    },
  }

  return {
    processor,
    calls,
    refundCalls,
    willReturn(result: PaymentResult) {
      next = result
    },
    willRefund(result: RefundResult) {
      nextRefund = result
    },
    reset() {
      calls.length = 0
      refundCalls.length = 0
      next = { success: true, providerPaymentId: 'pi_fake_1' }
      nextRefund = { success: true, providerRefundId: 're_fake_1' }
    },
  }
}

export async function createTestApp(opts?: { processor?: IPaymentProcessor }) {
  const logger = createLogger({ service: 'payment-service', level: 'silent' })
  const { db, pool } = createDb({
    url: TEST_DATABASE_URL,
    schema,
    log: logger,
  })
  const stub = stubProcessor()

  const app = await buildApp({
    db,
    logger,
    processor: opts?.processor ?? stub.processor,
  })

  await app.ready()

  return { app, db, pool, stub }
}

type App = Awaited<ReturnType<typeof createTestApp>>['app']

export function adminToken(app: App) {
  return app.jwt.sign({
    userId: ADMIN_ID,
    email: 'admin@test.com',
    role: 'admin',
  })
}

export function userToken(app: App, userId = DEFAULT_USER_ID) {
  return app.jwt.sign({
    userId,
    email: DEFAULT_USER_EMAIL,
    role: 'user',
  })
}

export function orderPlacedEvent(
  overrides?: Partial<{
    orderId: string
    userId: string
    total: number
    paymentMethodId: string
  }>,
) {
  return {
    orderId: overrides?.orderId ?? crypto.randomUUID(),
    userId: overrides?.userId ?? DEFAULT_USER_ID,
    email: DEFAULT_USER_EMAIL,
    items: [
      {
        productId: '00000000-0000-0000-0000-000000000101',
        name: 'Product 101',
        quantity: 2,
        price: 1500,
      },
    ],
    total: overrides?.total ?? 3000,
    paymentMethodId: overrides?.paymentMethodId ?? 'pm_card_visa',
  }
}

export function orderCancelledEvent(
  event: Pick<ReturnType<typeof orderPlacedEvent>, 'orderId' | 'userId'>,
) {
  return {
    orderId: event.orderId,
    userId: event.userId,
    email: DEFAULT_USER_EMAIL,
    status: 'cancelled' as const,
  }
}

export async function outboxEvents(db: Db, topic?: TopicName) {
  const rows = await db
    .select()
    .from(schema.outbox)
    .where(topic ? eq(schema.outbox.topic, topic) : undefined)
    .orderBy(asc(schema.outbox.createdAt))

  return rows.map((row) => ({
    topic: row.topic,
    key: row.key,
    data: row.payload,
  }))
}

export async function cleanDb(db: Db) {
  await db.execute(sql`DELETE FROM outbox`)
  await db.execute(sql`DELETE FROM payments`)
}
