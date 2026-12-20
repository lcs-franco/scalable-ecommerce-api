import { ApplicationError } from '@ecommerce/http'
import { ErrorCode } from '../ErrorCode.js'

export class CheckoutDeadlineExceeded extends ApplicationError {
  public override statusCode = 503
  public override code = ErrorCode.CHECKOUT_DEADLINE_EXCEEDED

  constructor() {
    super('The checkout took too long and was undone; no order was placed')
    this.name = 'CheckoutDeadlineExceeded'
  }
}
