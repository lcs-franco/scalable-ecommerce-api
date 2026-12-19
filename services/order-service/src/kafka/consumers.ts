import { type createConsumer, Topics } from '@ecommerce/events'
import type { FastifyBaseLogger } from 'fastify'
import type { OrderService } from '../services/order.service.js'

interface IDeps {
  consumer: ReturnType<typeof createConsumer>
  orderService: OrderService
  log: FastifyBaseLogger
}

export async function setupConsumers(deps: IDeps) {
  const { consumer, orderService, log } = deps

  await consumer.subscribe(Topics.PAYMENT_CONFIRMED, async (data) => {
    log.info({ orderId: data.orderId }, 'Payment confirmed — marking as paid')
    const result = await orderService.markAsPaid(data.orderId)

    // An order already paid is a redelivery. A cancelled order's charge is
    // refunded by payment-service on order.status-changed.
    if (!result.paid && result.status !== 'paid') {
      log.warn(
        { orderId: data.orderId, status: result.status },
        'Payment confirmed for an order that is no longer pending',
      )
    }
  })

  await consumer.subscribe(Topics.PAYMENT_FAILED, async (data) => {
    log.info({ orderId: data.orderId }, 'Payment failed — cancelling order')
    await orderService.markAsCancelled(data.orderId)
  })

  await consumer.start()
}
