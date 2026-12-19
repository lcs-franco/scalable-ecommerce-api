import { ApplicationError, CommonErrorCode } from '@ecommerce/http'

export class TransactionConflict extends ApplicationError {
  public override statusCode = 503
  public override code = CommonErrorCode.TRANSACTION_CONFLICT

  constructor(message = 'The stock update conflicted with another order') {
    super(message)
    this.name = 'TransactionConflict'
  }
}
