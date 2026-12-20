import { ORDER_STATUSES } from '@ecommerce/events'
import {
  index,
  integer,
  pgEnum,
  pgTable,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'

export const orderStatusEnum = pgEnum('order_status', ORDER_STATUSES)

export type OrderStatus = (typeof orderStatusEnum.enumValues)[number]

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').notNull(),
    userEmail: varchar('user_email').notNull(),
    status: orderStatusEnum('status').notNull().default('pending'),
    total: integer('total').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  // nullsFirst: desc() alone emits NULLS LAST, which ORDER BY ... DESC cannot scan in order
  (table) => [
    index('orders_user_id_created_at_id_idx').on(
      table.userId,
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    index('orders_created_at_id_idx').on(
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    index('orders_status_created_at_id_idx').on(
      table.status,
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
  ],
)

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    productId: uuid('product_id').notNull(),
    productName: varchar('product_name').notNull(),
    price: integer('price').notNull(),
    quantity: integer('quantity').notNull(),
  },
  (table) => [index('order_items_order_id_idx').on(table.orderId)],
)

export const checkoutAttemptStatusEnum = pgEnum('checkout_attempt_status', [
  'in_progress',
  'succeeded',
  'failed',
])

export const checkoutAttempts = pgTable(
  'checkout_attempts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').notNull(),
    key: varchar('key', { length: 255 }).notNull(),
    fingerprint: varchar('fingerprint', { length: 64 }).notNull(),
    status: checkoutAttemptStatusEnum('status')
      .notNull()
      .default('in_progress'),
    // Bumped when a stale attempt is taken over, so the run that lost it cannot record an outcome
    generation: integer('generation').notNull().default(1),
    orderId: uuid('order_id').references(() => orders.id),
    errorStatus: integer('error_status'),
    errorCode: varchar('error_code'),
    errorMessage: varchar('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('checkout_attempts_user_id_key_unique').on(table.userId, table.key),
  ],
)

export { outbox } from '@ecommerce/events/outbox'
