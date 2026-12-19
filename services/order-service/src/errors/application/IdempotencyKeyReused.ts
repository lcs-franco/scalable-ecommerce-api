import { ApplicationError } from '@ecommerce/http'
import { ErrorCode } from '../ErrorCode.js'

export class IdempotencyKeyReused extends ApplicationError {
  public override statusCode = 422
  public override code = ErrorCode.IDEMPOTENCY_KEY_REUSED

  constructor() {
    super('This Idempotency-Key was already used with a different request')
    this.name = 'IdempotencyKeyReused'
  }
}
