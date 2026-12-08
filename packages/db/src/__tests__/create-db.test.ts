import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import pg from 'pg'
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { createDb, runMigrations, type IPoolErrorLog } from '../index.js'

const TEST_DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://ecommerce:ecommerce_dev@localhost:5432/postgres'

const SLOW_MIGRATION_FOLDER = fileURLToPath(
  new URL('fixtures/slow-migration', import.meta.url),
)

describe('createDb', () => {
  it('survives an idle client losing its connection and logs the error', async () => {
    const log: IPoolErrorLog = { error: vi.fn() }
    const { db, pool } = createDb({ url: TEST_DATABASE_URL, schema: {}, log })

    try {
      const client = await pool.connect()

      client.release()

      const dropped = new Error(
        'terminating connection due to administrator command',
      )

      expect(() => client.emit('error', dropped)).not.toThrow()
      expect(log.error).toHaveBeenCalledWith(
        { err: dropped },
        'idle postgres client lost its connection',
      )
      expect(pool.totalCount).toBe(0)

      const result = await db.execute(sql`select 1 as ok`)

      expect(result.rows).toEqual([{ ok: 1 }])
    } finally {
      await pool.end()
    }
  })

  it('cancels every query longer than statementTimeoutMs and returns its connection to the pool', async () => {
    const { db, pool } = createDb({
      url: TEST_DATABASE_URL,
      schema: {},
      log: { error: vi.fn() },
      statementTimeoutMs: 100,
    })

    try {
      const startedAt = Date.now()

      const slowQueries = await Promise.allSettled(
        Array.from({ length: 10 }, () => db.execute(sql`select pg_sleep(5)`)),
      )

      expect(Date.now() - startedAt).toBeLessThan(2000)

      for (const query of slowQueries) {
        expect(query).toMatchObject({
          status: 'rejected',
          reason: { code: '57014' },
        })
      }

      const result = await db.execute(sql`select 1 as ok`)

      expect(result.rows).toEqual([{ ok: 1 }])
    } finally {
      await pool.end()
    }
  })
})

describe('runMigrations', () => {
  const databaseName = `migrations_test_${process.pid}`
  const adminPool = new pg.Pool({ connectionString: TEST_DATABASE_URL })

  beforeEach(async () => {
    await adminPool.query(`DROP DATABASE IF EXISTS ${databaseName}`)
    await adminPool.query(`CREATE DATABASE ${databaseName}`)
  })

  afterEach(async () => {
    await adminPool.query(
      `DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`,
    )
  })

  afterAll(async () => {
    await adminPool.end()
  })

  it('completes a migration longer than the statement timeout, and the timeout still applies afterwards', async () => {
    const url = new URL(TEST_DATABASE_URL)

    url.pathname = `/${databaseName}`

    const { db, pool } = createDb({
      url: url.toString(),
      schema: {},
      log: { error: vi.fn() },
      statementTimeoutMs: 100,
    })

    try {
      await runMigrations(db, SLOW_MIGRATION_FOLDER)

      const migrated = await db.execute(
        sql`select count(*)::int as rows from slow_migration_done`,
      )

      expect(migrated.rows).toEqual([{ rows: 0 }])

      await expect(db.execute(sql`select pg_sleep(1)`)).rejects.toMatchObject({
        code: '57014',
      })
    } finally {
      await pool.end()
    }
  })
})
