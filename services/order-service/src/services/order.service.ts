import type { ITokenPayload } from '@ecommerce/auth'
import {
  exactCreatedAt,
  type IKeysetCursor,
  keysetBefore,
  toPage,
} from '@ecommerce/db'
import { Topics } from '@ecommerce/events'
import { enqueue, type OutboxDb } from '@ecommerce/events/outbox'
import { and, desc, eq, getTableColumns } from 'drizzle-orm'
import type { createCartClient } from '../clients/cart.client.js'
import type { createProductClient } from '../clients/product.client.js'
import { saga } from '../config/saga.js'
import type { Db } from '../db/index.js'
import {
  checkoutAttempts,
  orderItems,
  orders,
  type OrderStatus,
} from '../db/schema.js'
import {
  ApplicationError,
  CheckoutDeadlineExceeded,
  CheckoutInProgress,
  IdempotencyKeyReused,
  InvalidStatusTransition,
  OrderNotFound,
  RecordedCheckoutFailure,
} from '../errors/index.js'
import {
  createCheckoutAttempts,
  type IClaim,
  requestFingerprint,
} from './checkout-attempts.js'

export interface IListOptions {
  userId?: string
  limit: number
  cursor?: IKeysetCursor
  status?: OrderStatus
}

type Order = typeof orders.$inferSelect

const VALID_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ['paid', 'cancelled'],
  paid: ['shipped', 'cancelled'],
  shipped: ['delivered'],
  delivered: [],
  cancelled: [],
}

export interface ICheckoutOptions {
  // Below the gateway's UPSTREAM_TIMEOUT_MS, so a checkout stops while its client still waits
  deadlineMs: number
  // An in-progress attempt older than this was left by a crash, and its key may run again
  staleAfterMs: number
}

export interface IPlaceOrderInput {
  user: Pick<ITokenPayload, 'userId' | 'email'>
  userToken: string
  idempotencyKey: string
  paymentMethodId: string
  requestId?: string
}

type CheckoutAttempt = typeof checkoutAttempts.$inferSelect

interface IDeps {
  db: Db
  cartClient: ReturnType<typeof createCartClient>
  productClient: ReturnType<typeof createProductClient>
  createSaga: typeof saga
  checkout: ICheckoutOptions
}

function enqueueStatusChanged(tx: OutboxDb, order: Order) {
  return enqueue(
    tx,
    Topics.ORDER_STATUS_CHANGED,
    {
      orderId: order.id,
      userId: order.userId,
      email: order.userEmail,
      status: order.status,
    },
    { key: order.id },
  )
}

export function createOrderService(deps: IDeps) {
  const { db, cartClient, productClient, createSaga, checkout } = deps
  const attempts = createCheckoutAttempts(db, checkout.staleAfterMs)

  function startDeadline() {
    const expiresAt = performance.now() + checkout.deadlineMs

    return () => {
      if (performance.now() >= expiresAt) throw new CheckoutDeadlineExceeded()
    }
  }

  function replay(recorded: CheckoutAttempt, fingerprint: string) {
    if (recorded.fingerprint !== fingerprint) throw new IdempotencyKeyReused()

    if (recorded.status === 'succeeded' && recorded.orderId) {
      return findById(recorded.orderId)
    }

    if (recorded.status === 'failed') {
      throw new RecordedCheckoutFailure({
        statusCode: recorded.errorStatus ?? 500,
        code: recorded.errorCode ?? '',
        message: recorded.errorMessage ?? '',
      })
    }

    throw new CheckoutInProgress()
  }

  async function placeOrder(input: IPlaceOrderInput) {
    const checkDeadline = startDeadline()
    const fingerprint = requestFingerprint({
      paymentMethodId: input.paymentMethodId,
    })
    const claimed = await attempts.claim(
      input.user.userId,
      input.idempotencyKey,
      fingerprint,
    )

    if ('recorded' in claimed) return replay(claimed.recorded, fingerprint)

    try {
      return await runCheckout(claimed.owned, input, checkDeadline)
    } catch (error) {
      // A domain failure is the answer to this key; anything else may be transient, so a retry runs again
      if (error instanceof ApplicationError) {
        await attempts.fail(claimed.owned, error)
      } else {
        await attempts.release(claimed.owned)
      }

      throw error
    }
  }

  async function runCheckout(
    owned: IClaim,
    input: IPlaceOrderInput,
    checkDeadline: () => void,
  ) {
    const { user, userToken, paymentMethodId, requestId } = input
    const { userId, email } = user
    const s = createSaga()

    return s.run(async () => {
      checkDeadline()

      const cart = await cartClient.checkout(userId, requestId)

      s.addCompensation(() => cartClient.restore(cart, userToken, requestId))
      checkDeadline()

      const validatedItems = await productClient.validateOrder(cart, requestId)

      s.addCompensation(() =>
        productClient.restoreStock(validatedItems, requestId),
      )
      checkDeadline()

      const total = validatedItems.reduce(
        (sum, item) => sum + item.price * item.quantity,
        0,
      )

      return db.transaction(async (tx) => {
        const [order] = await tx
          .insert(orders)
          .values({ userId, userEmail: email, total })
          .returning()

        const insertedItems = await tx
          .insert(orderItems)
          .values(
            validatedItems.map((item) => ({
              orderId: order.id,
              productId: item.productId,
              productName: item.name,
              price: item.price,
              quantity: item.quantity,
            })),
          )
          .returning()

        await enqueue(
          tx,
          Topics.ORDER_PLACED,
          {
            orderId: order.id,
            userId,
            email,
            items: validatedItems,
            total,
            paymentMethodId,
          },
          { key: order.id },
        )

        await attempts.succeed(tx, owned, order.id)

        return { ...order, items: insertedItems }
      })
    })
  }

  async function list(opts: IListOptions) {
    const conditions = []

    if (opts.userId) {
      conditions.push(eq(orders.userId, opts.userId))
    }

    if (opts.status) {
      conditions.push(eq(orders.status, opts.status))
    }

    if (opts.cursor) {
      conditions.push(keysetBefore(orders, opts.cursor))
    }

    const rows = await db
      .select({
        ...getTableColumns(orders),
        cursorCreatedAt: exactCreatedAt(orders.createdAt),
      })
      .from(orders)
      .where(and(...conditions))
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(opts.limit + 1)

    return toPage(rows, opts.limit)
  }

  async function findById(id: string) {
    const [order] = await db
      .select()
      .from(orders)
      .where(eq(orders.id, id))
      .limit(1)
    if (!order) throw new OrderNotFound()

    const items = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, id))

    return { ...order, items }
  }

  async function updateStatus(
    id: string,
    newStatus: OrderStatus,
    requestId?: string,
  ) {
    const [existing] = await db
      .select()
      .from(orders)
      .where(eq(orders.id, id))
      .limit(1)
    if (!existing) throw new OrderNotFound()

    const currentStatus = existing.status

    if (!VALID_TRANSITIONS[currentStatus].includes(newStatus)) {
      throw new InvalidStatusTransition(currentStatus, newStatus)
    }

    const updated =
      newStatus === 'cancelled'
        ? await cancel(id, currentStatus, requestId)
        : await transition(id, currentStatus, newStatus)

    if (!updated) {
      const [latest] = await db
        .select()
        .from(orders)
        .where(eq(orders.id, id))
        .limit(1)
      if (!latest) throw new OrderNotFound()

      throw new InvalidStatusTransition(latest.status, newStatus)
    }

    return updated
  }

  async function markAsPaid(
    orderId: string,
  ): Promise<{ paid: true } | { paid: false; status?: OrderStatus }> {
    if (await transition(orderId, 'pending', 'paid')) return { paid: true }

    const [current] = await db
      .select({ status: orders.status })
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1)

    return { paid: false, status: current?.status }
  }

  async function markAsCancelled(orderId: string) {
    await cancel(orderId, 'pending')
  }

  async function transition(
    orderId: string,
    from: OrderStatus,
    to: OrderStatus,
  ) {
    return db.transaction(async (tx) => {
      const [row] = await tx
        .update(orders)
        .set({ status: to })
        .where(and(eq(orders.id, orderId), eq(orders.status, from)))
        .returning()

      if (row) await enqueueStatusChanged(tx, row)

      return row
    })
  }

  async function cancel(
    orderId: string,
    from: OrderStatus,
    requestId?: string,
  ) {
    return db.transaction(async (tx) => {
      const [order] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.status, from)))
        // Held across the restore call so a concurrent markAsPaid cannot land
        // between the restore and the update.
        .for('update')
      if (!order) return undefined

      const items = await tx
        .select({
          productId: orderItems.productId,
          quantity: orderItems.quantity,
        })
        .from(orderItems)
        .where(eq(orderItems.orderId, orderId))

      await productClient.restoreOrderStock(orderId, items, requestId)

      const [row] = await tx
        .update(orders)
        .set({ status: 'cancelled' })
        .where(eq(orders.id, orderId))
        .returning()

      await enqueueStatusChanged(tx, row)

      return row
    })
  }

  return {
    placeOrder,
    list,
    findById,
    updateStatus,
    markAsPaid,
    markAsCancelled,
  }
}

export type OrderService = ReturnType<typeof createOrderService>
