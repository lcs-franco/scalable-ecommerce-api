import { type AnyColumn, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'

export interface IKeysetCursor {
  createdAt: string
  id: string
}

export interface IKeysetColumns {
  createdAt: AnyColumn
  id: AnyColumn
}

export interface IPage<T> {
  items: T[]
  nextCursor: string | null
}

const SEPARATOR = '|'
const CREATED_AT_FORMAT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/

function isRealTimestamp(createdAt: string) {
  const millisecondTimestamp = `${createdAt.slice(0, 23)}Z`
  const parsed = new Date(millisecondTimestamp)

  // Date rolls 02-30 over to 03-02 instead of rejecting it
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString() === millisecondTimestamp
  )
}

function encodeCursor({ createdAt, id }: IKeysetCursor) {
  return Buffer.from(`${createdAt}${SEPARATOR}${id}`).toString('base64url')
}

export const keysetCursor = z
  .string()
  .describe('Opaque cursor: the nextCursor of the previous page')
  .transform((value, ctx): IKeysetCursor => {
    const [createdAt = '', id = '', ...rest] = Buffer.from(value, 'base64url')
      .toString()
      .split(SEPARATOR)

    if (
      rest.length > 0 ||
      !CREATED_AT_FORMAT.test(createdAt) ||
      !isRealTimestamp(createdAt) ||
      !z.string().uuid().safeParse(id).success
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid cursor' })

      return z.NEVER
    }

    return { createdAt, id }
  })

// The column as a Date keeps only milliseconds; the cursor needs the exact microseconds.
export function exactCreatedAt(createdAt: AnyColumn) {
  return sql<string>`to_char(${createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
}

// A row-value comparison is what lets Postgres walk the (created_at, id) index.
export function keysetAfter(
  columns: IKeysetColumns,
  cursor: IKeysetCursor,
): SQL {
  return sql`(${columns.createdAt}, ${columns.id}) > (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
}

export function keysetBefore(
  columns: IKeysetColumns,
  cursor: IKeysetCursor,
): SQL {
  return sql`(${columns.createdAt}, ${columns.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
}

// Expects limit + 1 rows: the extra row only tells whether a next page exists.
export function toPage<T extends { id: string; cursorCreatedAt: string }>(
  rows: T[],
  limit: number,
): IPage<Omit<T, 'cursorCreatedAt'>> {
  const pageRows = rows.slice(0, limit)
  const last = pageRows.at(-1)
  const nextCursor =
    rows.length > limit && last
      ? encodeCursor({ createdAt: last.cursorCreatedAt, id: last.id })
      : null

  const items = pageRows.map(({ cursorCreatedAt: _, ...item }) => item)

  return { items, nextCursor }
}
