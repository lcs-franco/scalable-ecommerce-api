import {
  baseConfig,
  dbStatementTimeoutMs,
  jwtSecret,
  loadConfig,
} from '@ecommerce/service'
import { z } from 'zod'

export const config = loadConfig(
  baseConfig({ port: 3001 }).extend({
    DATABASE_URL: z.string().url(),
    DB_STATEMENT_TIMEOUT_MS: dbStatementTimeoutMs,
    KAFKA_BROKER: z.string().min(1),
    JWT_SECRET: jwtSecret,
  }),
)
