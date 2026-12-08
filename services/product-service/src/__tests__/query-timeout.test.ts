import { createDb } from '@ecommerce/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, TEST_DATABASE_URL } from './helpers.js'

describe('a query longer than the statement timeout', () => {
  let app: Awaited<ReturnType<typeof createTestApp>>['app']
  let pool: Awaited<ReturnType<typeof createTestApp>>['pool']

  const lockHolder = createDb({
    url: TEST_DATABASE_URL,
    schema: {},
    log: { error: () => {} },
  }).pool

  beforeAll(async () => {
    const ctx = await createTestApp({ statementTimeoutMs: 200 })

    app = ctx.app
    pool = ctx.pool
  })

  afterAll(async () => {
    await lockHolder.end()
    await app.close()
    await pool.end()
  })

  it('fails fast with 503 QUERY_TIMEOUT and frees its connections for the next requests', async () => {
    const lock = await lockHolder.connect()

    await lock.query('BEGIN')
    await lock.query('LOCK TABLE products IN ACCESS EXCLUSIVE MODE')

    try {
      const startedAt = Date.now()

      // A listing holds 2 connections, so 10 of them need the pool of 10 twice over
      const blocked = await Promise.all(
        Array.from({ length: 10 }, () =>
          app.inject({ method: 'GET', url: '/products' }),
        ),
      )

      expect(Date.now() - startedAt).toBeLessThan(5000)

      for (const res of blocked) {
        expect(res.statusCode).toBe(503)
        expect(res.json()).toEqual({
          error: 'QUERY_TIMEOUT',
          message: 'The database query took too long, retry later',
        })
      }

      const unlocked = await app.inject({ method: 'GET', url: '/categories' })

      expect(unlocked.statusCode).toBe(200)
    } finally {
      await lock.query('ROLLBACK')

      lock.release()
    }
  })
})
