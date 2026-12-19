import { ApplicationError } from '@ecommerce/http'
import { ErrorCode } from '../ErrorCode.js'

export class CheckoutInProgress extends ApplicationError {
  public override statusCode = 409
  public override code = ErrorCode.CHECKOUT_IN_PROGRESS

  constructor() {
    super(
      'A checkout with this Idempotency-Key is still in progress, retry later',
    )
    this.name = 'CheckoutInProgress'
  }
}
