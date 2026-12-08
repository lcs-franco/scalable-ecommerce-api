import { type SQL, sql } from 'drizzle-orm'
import {
  index,
  integer,
  type PgColumn,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'

interface ISearchableColumns {
  name: PgColumn
  description: PgColumn
}

// The search query must repeat this exact expression, or Postgres cannot use the index
export function productSearchVector(columns: ISearchableColumns): SQL {
  return sql`to_tsvector('simple', ${columns.name} || ' ' || ${columns.description})`
}

export const categories = pgTable('categories', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: varchar('name').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
})

export const products = pgTable(
  'products',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: varchar('name').notNull(),
    description: text('description').notNull().default(''),
    price: integer('price').notNull(),
    stock: integer('stock').notNull().default(0),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('products_created_at_id_idx').on(table.createdAt, table.id),
    index('products_category_id_created_at_id_idx').on(
      table.categoryId,
      table.createdAt,
      table.id,
    ),
    index('products_search_idx').using('gin', productSearchVector(table)),
  ],
)

export const stockRestorations = pgTable('stock_restorations', {
  orderId: uuid('order_id').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
})
