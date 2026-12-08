import { createDb } from '@ecommerce/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { categories, products } from '../db/schema.js'
import { createProductService } from '../services/product.service.js'
import { cleanDb, createTestApp, TEST_DATABASE_URL } from './helpers.js'

describe('product search when the ordered index walk runs out of budget', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>

  const lockHolder = createDb({
    url: TEST_DATABASE_URL,
    schema: {},
    log: { error: () => {} },
  }).pool

  beforeAll(async () => {
    ctx = await createTestApp()

    await cleanDb(ctx.db)

    const [category] = await ctx.db
      .insert(categories)
      .values({ name: 'Search plan' })
      .returning()

    await ctx.db.insert(products).values(
      ['Blue Lamp', 'Red Lamp', 'Blue Chair'].map((name) => ({
        name,
        description: 'Furniture',
        price: 1000,
        stock: 1,
        categoryId: category.id,
      })),
    )
  })

  afterAll(async () => {
    await cleanDb(ctx.db)
    await lockHolder.end()
    await ctx.app.close()
    await ctx.pool.end()
  })

  it('answers from the full-text index instead of failing', async () => {
    const service = createProductService(ctx.db, { searchWalkBudgetMs: 50 })
    const lock = await lockHolder.connect()

    await lock.query('BEGIN')
    await lock.query('LOCK TABLE products IN ACCESS EXCLUSIVE MODE')

    // The first attempt waits on the lock past its 50 ms budget; the fallback waits until it is released
    const released = new Promise((resolve) => setTimeout(resolve, 300)).then(
      async () => {
        await lock.query('ROLLBACK')

        lock.release()
      },
    )

    try {
      const page = await service.list({ limit: 10, q: 'blue' })

      expect(page.items.map((item) => item.name).sort()).toEqual([
        'Blue Chair',
        'Blue Lamp',
      ])
      expect(page.nextCursor).toBeNull()
    } finally {
      await released
    }
  })
})
