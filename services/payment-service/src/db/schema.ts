import {
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'
import type { ProviderName } from '../payments/payment-processor.js'

export const paymentStatusEnum = pgEnum('payment_status', [
  'pending',
  'confirmed',
  'failed',
  // Order cancelled while its charge may be in flight; the order.placed consumer settles it.
  'cancelling',
  'cancelled',
  'refunded',
  'refund_failed',
])

export const payments = pgTable('payments', {
  id: uuid('id').defaultRandom().primaryKey(),
  orderId: uuid('order_id').notNull().unique(),
  userId: uuid('user_id').notNull(),
  userEmail: varchar('user_email').notNull(),
  // Null when the order was cancelled before order.placed arrived.
  amount: integer('amount'),
  status: paymentStatusEnum('status').notNull().default('pending'),
  provider: text('provider').$type<ProviderName>(),
  providerPaymentId: varchar('provider_payment_id'),
  providerRefundId: varchar('provider_refund_id'),
  failureReason: text('failure_reason'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
})

export type Payment = typeof payments.$inferSelect

export { outbox } from '@ecommerce/events/outbox'
