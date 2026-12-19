import { ApplicationError } from '@ecommerce/http'

export class RecordedCheckoutFailure extends ApplicationError {
  public override statusCode: number
  public override code: string

  constructor(failure: { statusCode: number; code: string; message: string }) {
    super(failure.message)
    this.name = 'RecordedCheckoutFailure'
    this.statusCode = failure.statusCode
    this.code = failure.code
  }
}
