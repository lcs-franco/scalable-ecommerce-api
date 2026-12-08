import { sql } from 'drizzle-orm'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest'
import { products } from '../db/schema.js'
import { adminToken, cleanDb, createTestApp, userToken } from './helpers.js'

async function createCategory(app: any) {
  const res = await app.inject({
    method: 'POST',
    url: '/categories',
    headers: { authorization: `Bearer ${adminToken(app)}` },
    payload: { name: `Cat-${Date.now()}` },
  })

  return res.json()
}

type TestApp = Awaited<ReturnType<typeof createTestApp>>['app']

async function listAllPages(app: TestApp, query: string) {
  const pages: string[][] = []
  let cursor: string | null = null

  do {
    const url: string = `/products?${query}${cursor ? `&cursor=${cursor}` : ''}`
    const res = await app.inject({
      method: 'GET',
      url,
    })

    expect(res.statusCode).toBe(200)
    expect(res.json()).not.toHaveProperty('total')
    pages.push(res.json().items.map((item: { name: string }) => item.name))
    cursor = res.json().nextCursor
  } while (cursor)

  return pages
}

async function createProduct(app: any, categoryId: string, overrides = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/products',
    headers: { authorization: `Bearer ${adminToken(app)}` },
    payload: {
      name: 'Test Product',
      description: 'A test product',
      price: 1999,
      stock: 50,
      categoryId,
      ...overrides,
    },
  })

  return res.json()
}

describe('product routes', () => {
  let app: TestApp
  let db: Awaited<ReturnType<typeof createTestApp>>['db']
  let pool: Awaited<ReturnType<typeof createTestApp>>['pool']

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
    await app.close()
    await pool.end()
  })

  describe('POST /products', () => {
    it('should create a product as admin', async () => {
      const category = await createCategory(app)
      const res = await app.inject({
        method: 'POST',
        url: '/products',
        headers: { authorization: `Bearer ${adminToken(app)}` },
        payload: {
          name: 'Headphones',
          description: 'Wireless',
          price: 9999,
          stock: 10,
          categoryId: category.id,
        },
      })

      expect(res.statusCode).toBe(201)
      expect(res.json().name).toBe('Headphones')
      expect(res.json().price).toBe(9999)
    })

    it('should return 403 for non-admin', async () => {
      const category = await createCategory(app)
      const res = await app.inject({
        method: 'POST',
        url: '/products',
        headers: { authorization: `Bearer ${userToken(app)}` },
        payload: {
          name: 'Headphones',
          price: 9999,
          stock: 10,
          categoryId: category.id,
        },
      })

      expect(res.statusCode).toBe(403)
    })
  })

  describe('GET /products', () => {
    it('should walk every page in created_at, id order, with microsecond and exact ties', async () => {
      const category = await createCategory(app)
      const other = await createCategory(app)

      // Inserted out of order; names give the expected (created_at, id) order
      const rows = [
        ['p7', '2026-01-01T00:00:01.000000Z', 1, category.id],
        ['p6', '2026-01-01T00:00:00.000500Z', 9, category.id],
        ['p2', '2026-01-01T00:00:00.000002Z', 2, category.id],
        ['p4', '2026-01-01T00:00:00.000500Z', 4, category.id],
        ['p1', '2026-01-01T00:00:00.000001Z', 8, category.id],
        ['p5', '2026-01-01T00:00:00.000500Z', 5, category.id],
        ['p3', '2026-01-01T00:00:00.000003Z', 3, other.id],
      ] as const

      await db.insert(products).values(
        rows.map(([name, createdAt, idSuffix, categoryId]) => ({
          id: `00000000-0000-0000-0000-00000000000${idSuffix}`,
          name,
          description: name === 'p5' ? 'wireless' : 'wired',
          price: 100,
          categoryId,
          createdAt: sql`${createdAt}::timestamptz`,
        })),
      )

      expect(await listAllPages(app, 'limit=2')).toEqual([
        ['p1', 'p2'],
        ['p3', 'p4'],
        ['p5', 'p6'],
        ['p7'],
      ])
      expect(await listAllPages(app, 'limit=3')).toEqual([
        ['p1', 'p2', 'p3'],
        ['p4', 'p5', 'p6'],
        ['p7'],
      ])
      expect(await listAllPages(app, 'limit=7')).toEqual([
        ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'],
      ])
      expect(
        await listAllPages(app, `limit=2&categoryId=${category.id}`),
      ).toEqual([
        ['p1', 'p2'],
        ['p4', 'p5'],
        ['p6', 'p7'],
      ])
      expect(await listAllPages(app, 'limit=1&q=wired')).toEqual([
        ['p1'],
        ['p2'],
        ['p3'],
        ['p4'],
        ['p6'],
        ['p7'],
      ])
      expect(
        await listAllPages(app, `limit=2&q=wired&categoryId=${category.id}`),
      ).toEqual([['p1', 'p2'], ['p4', 'p6'], ['p7']])
      expect(await listAllPages(app, 'limit=2&q=wireless')).toEqual([['p5']])
    })

    it('should return an empty last page when nothing matches', async () => {
      const res = await app.inject({ method: 'GET', url: '/products' })

      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ items: [], nextCursor: null })
    })

    it.each([
      ['not base64url', '!!!'],
      ['no separator', Buffer.from('garbage').toString('base64url')],
      [
        'impossible date',
        Buffer.from(
          '2026-02-30T00:00:00.000000Z|00000000-0000-0000-0000-000000000001',
        ).toString('base64url'),
      ],
      [
        'invalid id',
        Buffer.from('2026-01-01T00:00:00.000000Z|not-a-uuid').toString(
          'base64url',
        ),
      ],
    ])(
      'should return 400 VALIDATION for a cursor with %s',
      async (_, cursor) => {
        const res = await app.inject({
          method: 'GET',
          url: `/products?cursor=${cursor}`,
        })

        expect(res.statusCode).toBe(400)
        expect(res.json().error).toBe('VALIDATION')
      },
    )

    it('should filter by categoryId', async () => {
      const cat1 = await createCategory(app)
      const cat2 = await createCategory(app)

      await createProduct(app, cat1.id, { name: 'In Cat1' })
      await createProduct(app, cat2.id, { name: 'In Cat2' })

      const res = await app.inject({
        method: 'GET',
        url: `/products?categoryId=${cat1.id}`,
      })

      expect(res.json().items).toHaveLength(1)
      expect(res.json().items[0].name).toBe('In Cat1')
    })
  })

  describe('GET /products?q=', () => {
    async function search(q: string) {
      const res = await app.inject({
        method: 'GET',
        url: `/products?q=${encodeURIComponent(q)}`,
      })

      expect(res.statusCode).toBe(200)

      return res
        .json()
        .items.map((item: { name: string }) => item.name)
        .sort()
    }

    beforeEach(async () => {
      const category = await createCategory(app)

      await createProduct(app, category.id, {
        name: 'Wireless Headphones',
        description: 'Over-ear, blue, noise cancelling',
      })
      await createProduct(app, category.id, {
        name: 'Running Shoes',
        description: 'Light shoes in blue mesh',
      })
      await createProduct(app, category.id, {
        name: 'Kakaka Lamp',
        description: 'A desk lamp',
      })
    })

    it('should match a word in the name', async () => {
      expect(await search('headphones')).toEqual(['Wireless Headphones'])
    })

    it('should match a word in the description', async () => {
      expect(await search('mesh')).toEqual(['Running Shoes'])
    })

    it('should require every word', async () => {
      expect(await search('blue')).toEqual([
        'Running Shoes',
        'Wireless Headphones',
      ])
      expect(await search('blue shoes')).toEqual(['Running Shoes'])
    })

    it('should not match part of a word', async () => {
      expect(await search('kak')).toEqual([])
      expect(await search('kakaka')).toEqual(['Kakaka Lamp'])
    })

    it('should ignore case', async () => {
      expect(await search('KAKAKA lamp')).toEqual(['Kakaka Lamp'])
    })

    it('should return no products for a query of only operators and punctuation', async () => {
      expect(await search('-" & | ! ( ) :*')).toEqual([])
    })
  })

  describe('GET /products/:id', () => {
    it('should return product with category name', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id)

      const res = await app.inject({
        method: 'GET',
        url: `/products/${product.id}`,
      })

      expect(res.statusCode).toBe(200)
      expect(res.json().categoryName).toBeDefined()
    })

    it('should return 404 for non-existent product', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/products/00000000-0000-0000-0000-000000000000',
      })

      expect(res.statusCode).toBe(404)
    })
  })

  describe('PATCH /products/:id', () => {
    it('should update product partially', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id, { price: 1000 })

      const res = await app.inject({
        method: 'PATCH',
        url: `/products/${product.id}`,
        headers: { authorization: `Bearer ${adminToken(app)}` },
        payload: { price: 2000 },
      })

      expect(res.statusCode).toBe(200)
      expect(res.json().price).toBe(2000)
    })
  })

  describe('DELETE /products/:id', () => {
    it('should delete product as admin', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id)

      const res = await app.inject({
        method: 'DELETE',
        url: `/products/${product.id}`,
        headers: { authorization: `Bearer ${adminToken(app)}` },
      })

      expect(res.statusCode).toBe(204)
    })
  })

  describe('POST /products/validate-order', () => {
    it('should return 401 for a user JWT and keep stock', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id, { stock: 10 })

      const res = await app.inject({
        method: 'POST',
        url: '/products/validate-order',
        headers: { authorization: `Bearer ${userToken(app)}` },
        payload: { items: [{ productId: product.id, quantity: 3 }] },
      })

      expect(res.statusCode).toBe(401)

      const after = await app.inject({
        method: 'GET',
        url: `/products/${product.id}`,
      })

      expect(after.json().stock).toBe(10)
    })

    it('should validate and decrement stock', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id, {
        name: 'Headphones',
        price: 5000,
        stock: 10,
      })

      const res = await app.inject({
        method: 'POST',
        url: '/products/validate-order',
        headers: { 'x-internal-token': 'test-internal-token' },
        payload: { items: [{ productId: product.id, quantity: 3 }] },
      })

      expect(res.statusCode).toBe(200)
      const body = res.json()

      expect(body.items).toHaveLength(1)
      expect(body.items[0]).toMatchObject({
        productId: product.id,
        name: 'Headphones',
        price: 5000,
        quantity: 3,
      })

      const after = await app.inject({
        method: 'GET',
        url: `/products/${product.id}`,
      })

      expect(after.json().stock).toBe(7)
    })

    it('should return 409 for insufficient stock', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id, { stock: 2 })

      const res = await app.inject({
        method: 'POST',
        url: '/products/validate-order',
        headers: { 'x-internal-token': 'test-internal-token' },
        payload: { items: [{ productId: product.id, quantity: 5 }] },
      })

      expect(res.statusCode).toBe(409)
      expect(res.json().error).toBe('INSUFFICIENT_STOCK')
    })

    it('should rollback all decrements if any item fails', async () => {
      const category = await createCategory(app)
      const p1 = await createProduct(app, category.id, {
        name: 'Product A',
        stock: 10,
      })
      const p2 = await createProduct(app, category.id, {
        name: 'Product B',
        stock: 1,
      })

      const res = await app.inject({
        method: 'POST',
        url: '/products/validate-order',
        headers: { 'x-internal-token': 'test-internal-token' },
        payload: {
          items: [
            { productId: p1.id, quantity: 5 },
            { productId: p2.id, quantity: 3 },
          ],
        },
      })

      expect(res.statusCode).toBe(409)

      const after = await app.inject({
        method: 'GET',
        url: `/products/${p1.id}`,
      })

      expect(after.json().stock).toBe(10)
    })

    it('should return 400 for empty items array', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/products/validate-order',
        headers: { 'x-internal-token': 'test-internal-token' },
        payload: { items: [] },
      })

      expect(res.statusCode).toBe(400)
    })
  })

  describe('POST /products/restore-stock', () => {
    it('should return 401 without valid token', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id, { stock: 10 })

      const res = await app.inject({
        method: 'POST',
        url: '/products/restore-stock',
        headers: { 'x-internal-token': 'wrong-token' },
        payload: { items: [{ productId: product.id, quantity: 3 }] },
      })

      expect(res.statusCode).toBe(401)
    })

    it('should restore stock with valid token', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id, { stock: 10 })

      await app.inject({
        method: 'POST',
        url: '/products/validate-order',
        headers: { 'x-internal-token': 'test-internal-token' },
        payload: { items: [{ productId: product.id, quantity: 3 }] },
      })

      const res = await app.inject({
        method: 'POST',
        url: '/products/restore-stock',
        headers: { 'x-internal-token': 'test-internal-token' },
        payload: { items: [{ productId: product.id, quantity: 3 }] },
      })

      expect(res.statusCode).toBe(200)

      const after = await app.inject({
        method: 'GET',
        url: `/products/${product.id}`,
      })

      expect(after.json().stock).toBe(10)
    })

    it('should return 404 for non-existent product', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/products/restore-stock',
        headers: { 'x-internal-token': 'test-internal-token' },
        payload: {
          items: [
            {
              productId: '00000000-0000-0000-0000-000000000000',
              quantity: 3,
            },
          ],
        },
      })

      expect(res.statusCode).toBe(404)
    })
  })

  describe('POST /products/orders/:orderId/restore-stock', () => {
    const ORDER_1 = '00000000-0000-0000-0000-00000000a001'
    const ORDER_2 = '00000000-0000-0000-0000-00000000a002'

    function restoreOrderStock(
      orderId: string,
      items: { productId: string; quantity: number }[],
      token = 'test-internal-token',
    ) {
      return app.inject({
        method: 'POST',
        url: `/products/orders/${orderId}/restore-stock`,
        headers: { 'x-internal-token': token },
        payload: { items },
      })
    }

    async function stockOf(productId: string) {
      const res = await app.inject({
        method: 'GET',
        url: `/products/${productId}`,
      })

      return res.json().stock
    }

    it('should return 401 without valid token', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id, { stock: 10 })

      const res = await restoreOrderStock(
        ORDER_1,
        [{ productId: product.id, quantity: 3 }],
        'wrong-token',
      )

      expect(res.statusCode).toBe(401)
      expect(await stockOf(product.id)).toBe(10)
    })

    it('should restore the order stock', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id, { stock: 10 })

      const res = await restoreOrderStock(ORDER_1, [
        { productId: product.id, quantity: 3 },
      ])

      expect(res.statusCode).toBe(200)
      expect(await stockOf(product.id)).toBe(13)
    })

    it('should restore only once per order', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id, { stock: 10 })
      const items = [{ productId: product.id, quantity: 3 }]

      const first = await restoreOrderStock(ORDER_1, items)
      const second = await restoreOrderStock(ORDER_1, items)

      expect(first.statusCode).toBe(200)
      expect(second.statusCode).toBe(200)
      expect(await stockOf(product.id)).toBe(13)
    })

    it('should restore each order separately', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id, { stock: 10 })
      const items = [{ productId: product.id, quantity: 3 }]

      await restoreOrderStock(ORDER_1, items)
      await restoreOrderStock(ORDER_2, items)

      expect(await stockOf(product.id)).toBe(16)
    })

    it('should skip products that no longer exist', async () => {
      const category = await createCategory(app)
      const product = await createProduct(app, category.id, { stock: 10 })

      const res = await restoreOrderStock(ORDER_1, [
        { productId: '00000000-0000-0000-0000-000000000000', quantity: 1 },
        { productId: product.id, quantity: 3 },
      ])

      expect(res.statusCode).toBe(200)
      expect(await stockOf(product.id)).toBe(13)
    })

    it('should return 400 for an invalid order id', async () => {
      const res = await restoreOrderStock('not-a-uuid', [
        { productId: '00000000-0000-0000-0000-000000000000', quantity: 1 },
      ])

      expect(res.statusCode).toBe(400)
    })
  })
})
