import {
  exactCreatedAt,
  type IKeysetCursor,
  keysetAfter,
  toPage,
} from '@ecommerce/db'
import { and, eq, gte, type SQL, sql } from 'drizzle-orm'
import type { Db } from '../db/index.js'
import {
  categories,
  products,
  productSearchVector,
  stockRestorations,
} from '../db/schema.js'
import { InsufficientStock, ProductNotFound } from '../errors/index.js'

interface IListOptions {
  limit: number
  cursor?: IKeysetCursor
  categoryId?: string
  q?: string
}

interface IOrderItem {
  productId: string
  quantity: number
}

interface IProductServiceOptions {
  searchWalkBudgetMs?: number
}

const DEFAULT_SEARCH_WALK_BUDGET_MS = 200
const QUERY_CANCELED = '57014'

// Every transaction locks product rows in the same order, so two orders sharing products cannot deadlock
function inLockOrder(items: IOrderItem[]) {
  return [...items].sort((a, b) =>
    a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0,
  )
}

export function createProductService(
  db: Db,
  {
    searchWalkBudgetMs = DEFAULT_SEARCH_WALK_BUDGET_MS,
  }: IProductServiceOptions = {},
) {
  async function list(opts: IListOptions) {
    const conditions: SQL[] = []

    if (opts.categoryId) {
      conditions.push(eq(products.categoryId, opts.categoryId))
    }

    if (opts.q) {
      conditions.push(
        sql`${productSearchVector(products)} @@ websearch_to_tsquery('simple', ${opts.q})`,
      )
    }

    if (opts.cursor) {
      conditions.push(keysetAfter(products, opts.cursor))
    }

    const selectPage = (executor: Pick<Db, 'select'>) =>
      executor
        .select({
          id: products.id,
          name: products.name,
          description: products.description,
          price: products.price,
          stock: products.stock,
          categoryId: products.categoryId,
          categoryName: categories.name,
          createdAt: products.createdAt,
          updatedAt: products.updatedAt,
          cursorCreatedAt: exactCreatedAt(products.createdAt),
        })
        .from(products)
        .leftJoin(categories, eq(products.categoryId, categories.id))
        .where(and(...conditions))
        .orderBy(products.createdAt, products.id)
        .limit(opts.limit + 1)

    if (!opts.q) return toPage(await selectPage(db), opts.limit)

    // The created_at walk finds a common word at once but reads every row for a rare one; the GIN index is the reverse
    const rows = await db.transaction(async (tx) => {
      try {
        return await tx.transaction(async (walk) => {
          await walk.execute(
            sql`SELECT set_config('statement_timeout', ${String(searchWalkBudgetMs)}, true)`,
          )

          return selectPage(walk)
        })
      } catch (error) {
        if ((error as { code?: string }).code !== QUERY_CANCELED) throw error

        await tx.execute(sql`SET LOCAL enable_indexscan = off`)

        return selectPage(tx)
      }
    })

    return toPage(rows, opts.limit)
  }

  async function findById(id: string) {
    const rows = await db
      .select({
        id: products.id,
        name: products.name,
        description: products.description,
        price: products.price,
        stock: products.stock,
        categoryId: products.categoryId,
        categoryName: categories.name,
        createdAt: products.createdAt,
        updatedAt: products.updatedAt,
      })
      .from(products)
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .where(eq(products.id, id))
      .limit(1)
    if (!rows[0]) throw new ProductNotFound()

    return rows[0]
  }

  async function create(data: {
    name: string
    description?: string
    price: number
    stock: number
    categoryId: string
  }) {
    const rows = await db.insert(products).values(data).returning()

    return rows[0]
  }

  async function update(
    id: string,
    data: {
      name?: string
      description?: string
      price?: number
      stock?: number
      categoryId?: string
    },
  ) {
    const rows = await db
      .update(products)
      .set(data)
      .where(eq(products.id, id))
      .returning()
    if (!rows[0]) throw new ProductNotFound()

    return rows[0]
  }

  async function remove(id: string) {
    const rows = await db
      .delete(products)
      .where(eq(products.id, id))
      .returning()
    if (!rows[0]) throw new ProductNotFound()
  }

  async function validateOrder(items: IOrderItem[]) {
    return db.transaction(async (tx) => {
      const validated = []

      for (const item of inLockOrder(items)) {
        const rows = await tx
          .update(products)
          .set({
            stock: sql`stock - ${item.quantity}`,
          })
          .where(
            and(
              eq(products.id, item.productId),
              gte(products.stock, item.quantity),
            ),
          )
          .returning()

        if (!rows[0]) throw new InsufficientStock(item.productId)

        validated.push({
          productId: rows[0].id,
          name: rows[0].name,
          price: rows[0].price,
          quantity: item.quantity,
        })
      }

      return validated
    })
  }

  async function restoreStock(items: IOrderItem[]) {
    return db.transaction(async (tx) => {
      for (const item of inLockOrder(items)) {
        const [updated] = await tx
          .update(products)
          .set({
            stock: sql`stock + ${item.quantity}`,
          })
          .where(eq(products.id, item.productId))
          .returning()

        if (!updated) throw new ProductNotFound()
      }
    })
  }

  async function restoreOrderStock(orderId: string, items: IOrderItem[]) {
    await db.transaction(async (tx) => {
      const claimed = await tx
        .insert(stockRestorations)
        .values({ orderId })
        .onConflictDoNothing()
        .returning()
      if (claimed.length === 0) return

      // Deleted products are skipped: a 404 would fail every redelivery.
      for (const item of inLockOrder(items)) {
        await tx
          .update(products)
          .set({ stock: sql`stock + ${item.quantity}` })
          .where(eq(products.id, item.productId))
      }
    })
  }

  return {
    list,
    findById,
    create,
    update,
    remove,
    validateOrder,
    restoreStock,
    restoreOrderStock,
  }
}
