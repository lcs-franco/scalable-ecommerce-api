import { createDb } from '@ecommerce/db'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { categories, products } from '../db/schema.js'
import { cleanDb, createTestApp, TEST_DATABASE_URL } from './helpers.js'

type TestContext = Awaited<ReturnType<typeof createTestApp>>

describe('concurrent orders sharing products', () => {
  let app: TestContext['app']
  let db: TestContext['db']
  let pool: TestContext['pool']

  const lockHolder = createDb({
    url: TEST_DATABASE_URL,
    schema: {},
    log: { error: () => {} },
  }).pool

  beforeAll(async () => {
    const ctx = await createTestApp()

    app = ctx.app
    db = ctx.db
    pool = ctx.pool
  })

  afterEach(async () => {
    await cleanDb(db)
  })

  afterAll(async () => {
    await lockHolder.end()
    await app.close()
    await pool.end()
  })

  async function waitForLockWaiters(count: number) {
    const deadline = Date.now() + 5000

    while (Date.now() < deadline) {
      const { rows } = await lockHolder.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      )

      if (rows[0].waiting >= count) return

      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    throw new Error(`Expected ${count} requests waiting on a row lock`)
  }

  function validateOrder(items: { productId: string; quantity: number }[]) {
    return app.inject({
      method: 'POST',
      url: '/products/validate-order',
      headers: { 'x-internal-token': 'test-internal-token' },
      payload: { items },
    })
  }

  it('validates both when they list the same products in opposite order', async () => {
    const [category] = await db
      .insert(categories)
      .values({ name: 'Contention' })
      .returning()
    const [a, b] = await db
      .insert(products)
      .values(
        ['A', 'B'].map((name) => ({
          name,
          price: 1000,
          stock: 10,
          categoryId: category.id,
        })),
      )
      .returning()

    // Holding both rows queues both requests on their first item, so on release each locks its first row before asking for its second
    const lock = await lockHolder.connect()

    await lock.query('BEGIN')
    await lock.query('SELECT 1 FROM products WHERE id = ANY($1) FOR UPDATE', [
      [a.id, b.id],
    ])

    const pending = Promise.all([
      validateOrder([
        { productId: a.id, quantity: 1 },
        { productId: b.id, quantity: 1 },
      ]),
      validateOrder([
        { productId: b.id, quantity: 1 },
        { productId: a.id, quantity: 1 },
      ]),
    ])

    try {
      await waitForLockWaiters(2)
    } finally {
      await lock.query('ROLLBACK')

      lock.release()
    }

    const responses = await pending

    expect(responses.map((res) => res.statusCode)).toEqual([200, 200])

    const stock = await db
      .select({ id: products.id, stock: products.stock })
      .from(products)

    expect(stock).toEqual(
      expect.arrayContaining([
        { id: a.id, stock: 8 },
        { id: b.id, stock: 8 },
      ]),
    )
  })
})
