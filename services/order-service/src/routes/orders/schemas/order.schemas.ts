import { keysetCursor } from '@ecommerce/db'
import { ORDER_STATUSES } from '@ecommerce/events'
import { z } from 'zod'

export const OrderParamsSchema = z.object({
  id: z.string().uuid(),
})

export const ListOrdersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: keysetCursor.optional(),
  status: z.enum(ORDER_STATUSES).optional(),
})

export const PlaceOrderBodySchema = z.object({
  paymentMethodId: z.string().min(1).max(255),
})

// passthrough keeps Authorization and the other headers the route still reads
export const PlaceOrderHeadersSchema = z
  .object({
    'idempotency-key': z
      .string()
      .min(1)
      .max(255)
      .describe(
        'Client-generated key, unique per checkout attempt of this user. A retry with the same key returns the first outcome.',
      ),
  })
  .passthrough()

export const UpdateStatusBodySchema = z.object({
  status: z.enum(ORDER_STATUSES),
})
