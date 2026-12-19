import { ApplicationError } from '@ecommerce/http'

export interface ICheckoutFailure {
  statusCode: number
  code: string
  message: string
}

export class RecordedCheckoutFailure extends ApplicationError {
  public override statusCode: number
  public override code: string

  constructor(failure: ICheckoutFailure) {
    super(failure.message)
    this.name = 'RecordedCheckoutFailure'
    this.statusCode = failure.statusCode
    this.code = failure.code
  }
}
