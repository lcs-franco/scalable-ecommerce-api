import { and, eq, lt, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import type { Db } from '../db/index.js'
import { checkoutAttempts } from '../db/schema.js'
import {
  CheckoutInProgress,
  type ICheckoutFailure,
  IdempotencyKeyReused,
  RecordedCheckoutFailure,
} from '../errors/index.js'
import type { IPlaceOrderInput } from './order.service.js'

type CheckoutAttempt = typeof checkoutAttempts.$inferSelect

export interface IOwnedAttempt {
  id: string
  generation: number
}

type ClaimResult = { owned: IOwnedAttempt } | { recorded: CheckoutAttempt }

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

export function requestFingerprint({
  paymentMethodId,
}: Pick<IPlaceOrderInput, 'paymentMethodId'>) {
  return createHash('sha256')
    .update(JSON.stringify({ paymentMethodId }))
    .digest('hex')
}

function failureColumns({ statusCode, code, message }: ICheckoutFailure) {
  return { errorStatus: statusCode, errorCode: code, errorMessage: message }
}

function recordedFailure(attempt: CheckoutAttempt): ICheckoutFailure {
  const { errorStatus, errorCode, errorMessage } = attempt

  if (errorStatus === null || errorCode === null || errorMessage === null) {
    throw new Error(
      `Checkout attempt ${attempt.id} is failed but has no recorded failure`,
    )
  }

  return { statusCode: errorStatus, code: errorCode, message: errorMessage }
}

export function replay(recorded: CheckoutAttempt, fingerprint: string): string {
  if (recorded.fingerprint !== fingerprint) throw new IdempotencyKeyReused()

  if (recorded.status === 'succeeded' && recorded.orderId) {
    return recorded.orderId
  }

  if (recorded.status === 'failed') {
    throw new RecordedCheckoutFailure(recordedFailure(recorded))
  }

  throw new CheckoutInProgress()
}

function ownedBy({ id, generation }: IOwnedAttempt) {
  return and(
    eq(checkoutAttempts.id, id),
    eq(checkoutAttempts.generation, generation),
    eq(checkoutAttempts.status, 'in_progress'),
  )
}

export function createCheckoutAttempts(db: Db, staleAfterMs: number) {
  async function tryClaim(userId: string, key: string, fingerprint: string) {
    const [owned] = await db
      .insert(checkoutAttempts)
      .values({ userId, key, fingerprint })
      .onConflictDoUpdate({
        target: [checkoutAttempts.userId, checkoutAttempts.key],
        set: {
          generation: sql`${checkoutAttempts.generation} + 1`,
          updatedAt: sql`now()`,
        },
        setWhere: and(
          eq(checkoutAttempts.status, 'in_progress'),
          eq(checkoutAttempts.fingerprint, fingerprint),
          lt(
            checkoutAttempts.updatedAt,
            sql`now() - make_interval(secs => ${staleAfterMs / 1000})`,
          ),
        ),
      })
      .returning({
        id: checkoutAttempts.id,
        generation: checkoutAttempts.generation,
      })

    return owned
  }

  // Takes the key, or returns what is recorded under it; a stale in-progress attempt is taken over
  async function claim(
    userId: string,
    key: string,
    fingerprint: string,
  ): Promise<ClaimResult> {
    // A second pass covers a key released between the insert and the read
    for (let pass = 0; pass < 2; pass++) {
      const owned = await tryClaim(userId, key, fingerprint)

      if (owned) return { owned }

      const [recorded] = await db
        .select()
        .from(checkoutAttempts)
        .where(
          and(
            eq(checkoutAttempts.userId, userId),
            eq(checkoutAttempts.key, key),
          ),
        )

      if (recorded) return { recorded }
    }

    throw new CheckoutInProgress()
  }

  async function succeed(tx: Tx, owned: IOwnedAttempt, orderId: string) {
    const [marked] = await tx
      .update(checkoutAttempts)
      .set({ status: 'succeeded', orderId, updatedAt: sql`now()` })
      .where(ownedBy(owned))
      .returning({ id: checkoutAttempts.id })

    // Another run took the key over as stale: this order must not commit
    if (!marked) throw new CheckoutInProgress()
  }

  async function fail(owned: IOwnedAttempt, failure: ICheckoutFailure) {
    await db
      .update(checkoutAttempts)
      .set({
        status: 'failed',
        ...failureColumns(failure),
        updatedAt: sql`now()`,
      })
      .where(ownedBy(owned))
  }

  async function release(owned: IOwnedAttempt) {
    await db.delete(checkoutAttempts).where(ownedBy(owned))
  }

  return { claim, succeed, fail, release }
}
