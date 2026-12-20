import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { eq, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { checkoutAttempts, orders } from '../db/schema.js'
import { CartEmpty, TransactionConflict } from '../errors/index.js'
import {
  cleanDb,
  createTestApp,
  DEFAULT_CHECKOUT_OPTIONS,
  mockCartClient,
  mockProductClient,
  outboxEvents,
  userToken,
} from './helpers.js'

type TestContext = Awaited<ReturnType<typeof createTestApp>>

const OTHER_USER_ID = '00000000-0000-0000-0000-0000000000cc'
const PAYMENT_METHOD_ID = 'pm_card_visa'

function countingCartClient() {
  const cartClient = mockCartClient()
  const calls = { checkout: 0, restore: 0 }
  const { checkout } = cartClient

  cartClient.checkout = async (userId, requestId) => {
    calls.checkout++

    return checkout(userId, requestId)
  }

  cartClient.restore = async () => {
    calls.restore++
  }

  return { cartClient, calls }
}

function countingProductClient() {
  const productClient = mockProductClient()
  const calls = { validateOrder: 0, restoreStock: 0 }
  const { validateOrder } = productClient

  productClient.validateOrder = async (items, requestId) => {
    calls.validateOrder++

    return validateOrder(items, requestId)
  }

  productClient.restoreStock = async () => {
    calls.restoreStock++
  }

  return { productClient, calls }
}

describe('checkout idempotency and deadline', () => {
  let shared: TestContext

  beforeAll(async () => {
    shared = await createTestApp()
  })

  afterEach(async () => {
    await cleanDb(shared.db)
  })

  afterAll(async () => {
    await shared.app.close()
    await shared.pool.end()
  })

  async function withApp(
    overrides: Parameters<typeof createTestApp>[0],
    fn: (ctx: TestContext) => Promise<void>,
  ) {
    const ctx = await createTestApp(overrides)

    try {
      await fn(ctx)
    } finally {
      await ctx.app.close()
      await ctx.pool.end()
    }
  }

  function checkout(
    ctx: TestContext,
    key: string | undefined,
    opts: { userId?: string; paymentMethodId?: string } = {},
  ) {
    return ctx.app.inject({
      method: 'POST',
      url: '/orders',
      headers: {
        authorization: `Bearer ${userToken(ctx.app, opts.userId)}`,
        ...(key === undefined ? {} : { 'idempotency-key': key }),
      },
      payload: { paymentMethodId: opts.paymentMethodId ?? PAYMENT_METHOD_ID },
    })
  }

  async function orderCount() {
    const [row] = await shared.db
      .select({ count: sql<number>`count(*)::int` })
      .from(orders)

    return row.count
  }

  it('should return 400 VALIDATION and place nothing without an Idempotency-Key', async () => {
    const res = await checkout(shared, undefined)

    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('VALIDATION')
    expect(await orderCount()).toBe(0)
  })

  it('should return the same order on a retry with the same key and place no second one', async () => {
    const { cartClient, calls } = countingCartClient()

    await withApp({ cartClient }, async (ctx) => {
      const key = randomUUID()
      const first = await checkout(ctx, key)
      const retry = await checkout(ctx, key)

      expect(first.statusCode).toBe(201)
      expect(retry.statusCode).toBe(201)
      expect(retry.json()).toEqual(first.json())
      expect(calls.checkout).toBe(1)
      expect(await orderCount()).toBe(1)
      expect(await outboxEvents(ctx.db)).toHaveLength(1)
    })
  })

  it('should scope keys per user', async () => {
    const key = randomUUID()
    const mine = await checkout(shared, key)
    const theirs = await checkout(shared, key, { userId: OTHER_USER_ID })

    expect(mine.statusCode).toBe(201)
    expect(theirs.statusCode).toBe(201)
    expect(theirs.json().id).not.toBe(mine.json().id)
  })

  it('should return 422 when the key is reused with a different body', async () => {
    const key = randomUUID()

    await checkout(shared, key)

    const res = await checkout(shared, key, {
      paymentMethodId: 'pm_card_chargeDeclined',
    })

    expect(res.statusCode).toBe(422)
    expect(res.json().error).toBe('IDEMPOTENCY_KEY_REUSED')
    expect(await orderCount()).toBe(1)
  })

  it('should return 409 while a checkout with the same key is in progress', async () => {
    const cartClient = mockCartClient()
    const { checkout: originalCheckout } = cartClient
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let started!: () => void
    const inCheckout = new Promise<void>((resolve) => {
      started = resolve
    })

    cartClient.checkout = async (userId) => {
      started()
      await released

      return originalCheckout(userId)
    }

    await withApp({ cartClient }, async (ctx) => {
      const key = randomUUID()
      const first = checkout(ctx, key)

      await inCheckout

      const concurrent = await checkout(ctx, key)

      release()

      expect(concurrent.statusCode).toBe(409)
      expect(concurrent.json().error).toBe('CHECKOUT_IN_PROGRESS')
      expect((await first).statusCode).toBe(201)
      expect(await orderCount()).toBe(1)
    })
  })

  it('should replay a domain failure without running the checkout again', async () => {
    const cartClient = mockCartClient()
    let checkouts = 0

    cartClient.checkout = async () => {
      checkouts++
      throw new CartEmpty()
    }

    await withApp({ cartClient }, async (ctx) => {
      const key = randomUUID()
      const first = await checkout(ctx, key)
      const retry = await checkout(ctx, key)

      expect(first.statusCode).toBe(400)
      expect(retry.statusCode).toBe(400)
      expect(retry.json()).toEqual(first.json())
      expect(checkouts).toBe(1)
    })
  })

  it('should answer 500 instead of replaying a failed attempt with no recorded failure', async () => {
    const cartClient = mockCartClient()

    cartClient.checkout = async () => {
      throw new CartEmpty()
    }

    await withApp({ cartClient }, async (ctx) => {
      const key = randomUUID()

      await checkout(ctx, key)
      await shared.db
        .update(checkoutAttempts)
        .set({ errorCode: null })
        .where(eq(checkoutAttempts.key, key))

      const retry = await checkout(ctx, key)

      expect(retry.statusCode).toBe(500)
      expect(retry.json().error).toBe('INTERNAL_SERVER_ERROR')
    })
  })

  it('should release the key after an unexpected failure, so a retry runs again', async () => {
    const productClient = mockProductClient()
    const { validateOrder } = productClient
    let failNext = true

    productClient.validateOrder = async (items, requestId) => {
      if (failNext) {
        failNext = false
        throw new Error('Product validation failed: 502 Bad Gateway')
      }

      return validateOrder(items, requestId)
    }

    await withApp({ productClient }, async (ctx) => {
      const key = randomUUID()
      const first = await checkout(ctx, key)
      const retry = await checkout(ctx, key)

      expect(first.statusCode).toBe(500)
      expect(retry.statusCode).toBe(201)
      expect(await orderCount()).toBe(1)
    })
  })

  it('should replay a transaction conflict for the same key and run again for a new key', async () => {
    const productClient = mockProductClient()
    const { validateOrder } = productClient
    let validations = 0

    productClient.validateOrder = async (items, requestId) => {
      validations++

      if (validations === 1) throw new TransactionConflict()

      return validateOrder(items, requestId)
    }

    await withApp({ productClient }, async (ctx) => {
      const key = randomUUID()
      const first = await checkout(ctx, key)
      const retry = await checkout(ctx, key)

      expect(first.statusCode).toBe(503)
      expect(first.json().error).toBe('TRANSACTION_CONFLICT')
      expect(retry.statusCode).toBe(503)
      expect(retry.json()).toEqual(first.json())
      expect(validations).toBe(1)

      const fresh = await checkout(ctx, randomUUID())

      expect(fresh.statusCode).toBe(201)
      expect(await orderCount()).toBe(1)
    })
  })

  describe('deadline', () => {
    const deadline = { ...DEFAULT_CHECKOUT_OPTIONS, deadlineMs: 50 }

    it('should stop before placing the order, restore cart and stock, and replay the failure', async () => {
      const cart = countingCartClient()
      const product = countingProductClient()
      const { validateOrder } = product.productClient

      product.productClient.validateOrder = async (items, requestId) => {
        await sleep(100)

        return validateOrder(items, requestId)
      }

      await withApp(
        {
          cartClient: cart.cartClient,
          productClient: product.productClient,
          checkout: deadline,
        },
        async (ctx) => {
          const key = randomUUID()
          const res = await checkout(ctx, key)

          expect(res.statusCode).toBe(503)
          expect(res.json().error).toBe('CHECKOUT_DEADLINE_EXCEEDED')
          expect(await orderCount()).toBe(0)
          expect(await outboxEvents(ctx.db)).toEqual([])
          expect(cart.calls.restore).toBe(1)
          expect(product.calls.restoreStock).toBe(1)

          const retry = await checkout(ctx, key)

          expect(retry.statusCode).toBe(503)
          expect(retry.json()).toEqual(res.json())
          expect(cart.calls.checkout).toBe(1)
          expect(product.calls.validateOrder).toBe(1)
          expect(await orderCount()).toBe(0)
        },
      )
    })

    it('should not validate stock once the cart checkout spent the budget', async () => {
      const cart = countingCartClient()
      const product = countingProductClient()
      const { checkout: cartCheckout } = cart.cartClient

      cart.cartClient.checkout = async (userId, requestId) => {
        await sleep(100)

        return cartCheckout(userId, requestId)
      }

      await withApp(
        {
          cartClient: cart.cartClient,
          productClient: product.productClient,
          checkout: deadline,
        },
        async (ctx) => {
          const res = await checkout(ctx, randomUUID())

          expect(res.statusCode).toBe(503)
          expect(product.calls.validateOrder).toBe(0)
          expect(cart.calls.restore).toBe(1)
          expect(await orderCount()).toBe(0)
        },
      )
    })
  })

  describe('an attempt left in progress by a crash', () => {
    // A recorded attempt turned back to in_progress, as a process that died mid-checkout leaves it
    async function crashedAttempt(key: string, ageMs: number) {
      const cartClient = mockCartClient()

      cartClient.checkout = async () => {
        throw new CartEmpty()
      }

      await withApp({ cartClient }, async (ctx) => {
        await checkout(ctx, key)
      })

      await shared.db
        .update(checkoutAttempts)
        .set({
          status: 'in_progress',
          errorStatus: null,
          errorCode: null,
          errorMessage: null,
          updatedAt: sql`now() - make_interval(secs => ${ageMs / 1000})`,
        })
        .where(eq(checkoutAttempts.key, key))
    }

    it('should answer 409 while it is younger than the stale limit', async () => {
      const key = randomUUID()

      await crashedAttempt(key, 1000)

      const res = await checkout(shared, key)

      expect(res.statusCode).toBe(409)
      expect(await orderCount()).toBe(0)
    })

    it('should run again once stale', async () => {
      const key = randomUUID()

      await crashedAttempt(key, DEFAULT_CHECKOUT_OPTIONS.staleAfterMs + 1000)

      const res = await checkout(shared, key)

      expect(res.statusCode).toBe(201)
      expect(await orderCount()).toBe(1)

      const retry = await checkout(shared, key)

      expect(retry.json().id).toBe(res.json().id)
    })
  })
})
