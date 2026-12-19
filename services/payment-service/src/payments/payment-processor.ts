export type ProviderName = 'stripe' | 'fake'

export type Cents = number

export interface IProcessPaymentInput {
  amount: Cents
  currency: string
  paymentMethod: string
  idempotencyKey: `order-${string}`
  metadata: Record<string, string>
}

export type PaymentResult =
  | { success: true; providerPaymentId: string }
  | { success: false; reason: string; providerPaymentId?: string }

export interface IRefundInput {
  providerPaymentId: string
  idempotencyKey: `refund-order-${string}`
}

// A refund the provider refuses for good is a failure; a transient error throws, so the event is redelivered.
export type RefundResult =
  | { success: true; providerRefundId?: string }
  | { success: false; reason: string }

export interface IPaymentProcessor {
  readonly name: ProviderName
  processPayment(input: IProcessPaymentInput): Promise<PaymentResult>
  refund(input: IRefundInput): Promise<RefundResult>
}
