import {
  baseConfig,
  dbStatementTimeoutMs,
  internalServiceToken,
  jwtSecret,
  loadConfig,
} from '@ecommerce/service'
import { z } from 'zod'

export const config = loadConfig(
  baseConfig({ port: 3004 }).extend({
    DATABASE_URL: z.string().url(),
    DB_STATEMENT_TIMEOUT_MS: dbStatementTimeoutMs,
    JWT_SECRET: jwtSecret,
    KAFKA_BROKER: z.string().default('localhost:9092'),
    CART_SERVICE_URL: z.string().url(),
    PRODUCT_SERVICE_URL: z.string().url(),
    INTERNAL_SERVICE_TOKEN: internalServiceToken,
    // Below the gateway's UPSTREAM_TIMEOUT_MS (10s): past it, the checkout is undone and recorded as failed, so a retry with the same key replays that failure
    CHECKOUT_DEADLINE_MS: z.coerce.number().int().positive().default(8000),
  }),
)
