import { check, sleep } from 'k6'
import http, { type RefinedResponse, type ResponseType } from 'k6/http'
import { Counter } from 'k6/metrics'
import type { Options, Scenario } from 'k6/options'
import { type ISession, login, loginUsers, vuSession } from '../lib/auth.ts'
import { newIdempotencyKey, send, sendBatch } from '../lib/http.ts'
import { SUMMARY_TREND_STATS, summary } from '../lib/summary.ts'
import {
  DEFAULT_LATENCY,
  type ILatencyLimit,
  thresholds,
} from '../lib/thresholds.ts'
import { email, HOT_PRODUCT, pickProduct, uuid } from '../lib/world.ts'

// One case per run, so the invariants verify.sh checks belong to one hypothesis
const CASE = __ENV.CONTENTION_CASE

// vuSession gives each VU its own user, so the VU pool can never outgrow the logged-in users
const USERS = Number(__ENV.K6_USERS || 200)
const CHECKOUT_LATENCY: ILatencyLimit = { p95: 1000, p99: 2000 }
const BIG_CART_USER = 10
const BIG_CART_ITEMS = 1000
const CART_FILL_BATCH = 50
const DEADLOCK_PRODUCTS = [1, 2]
// Asking again under the same key until the checkout's outcome is known: well past order-service's deadline
const RESOLVE_ATTEMPTS = 30
const RESOLVE_INTERVAL_S = 1

const placed = new Counter('orders_placed')
const soldOut = new Counter('orders_sold_out')
const failed = new Counter('orders_failed')
const unresolved = new Counter('orders_unresolved')

interface ICase {
  traffic: Record<string, Scenario>
  // Statuses that are an answer, not a failure (k6 counts the rest in http_req_failed)
  expectedStatuses: number[]
  latency: Record<string, ILatencyLimit>
}

function rate(fallback: number) {
  return Number(__ENV.CONTENTION_RATE || fallback)
}

function arrivals(perSecond: number, duration: string, exec: string): Scenario {
  return {
    executor: 'constant-arrival-rate',
    rate: perSecond,
    timeUnit: '1s',
    duration,
    preAllocatedVUs: Math.min(50, USERS),
    maxVUs: USERS,
    exec,
  }
}

const CASES: Record<string, ICase> = {
  hot: {
    traffic: { hot: arrivals(rate(50), '1m', 'buyHot') },
    expectedStatuses: [409],
    latency: {
      '/api/cart/items': DEFAULT_LATENCY,
      '/api/orders': CHECKOUT_LATENCY,
    },
  },
  // Same traffic on the seed's popular products: what the hot row costs on its own
  'hot-control': {
    traffic: { 'hot-control': arrivals(rate(50), '1m', 'buyPopular') },
    expectedStatuses: [409],
    latency: {
      '/api/cart/items': DEFAULT_LATENCY,
      '/api/orders': CHECKOUT_LATENCY,
    },
  },
  deadlock: {
    traffic: { deadlock: arrivals(rate(50), '30s', 'buyCrossed') },
    // 409 CHECKOUT_IN_PROGRESS: a retry after a 504 found the checkout still running
    expectedStatuses: [409],
    latency: {
      '/api/cart/items': DEFAULT_LATENCY,
      '/api/orders': CHECKOUT_LATENCY,
    },
  },
  'big-cart': {
    traffic: {
      buyers: arrivals(rate(10), '3m', 'buyPopular'),
      big: {
        executor: 'per-vu-iterations',
        vus: 1,
        iterations: 1,
        startTime: '1m',
        maxDuration: '2m',
        exec: 'checkoutBigCart',
      },
    },
    // 409 CHECKOUT_IN_PROGRESS: a retry after a 504 found the checkout still running
    expectedStatuses: [409],
    latency: {
      '/api/cart/items': DEFAULT_LATENCY,
      '/api/orders': CHECKOUT_LATENCY,
    },
  },
  'cancel-race': {
    traffic: { 'cancel-race': arrivals(rate(5), '1m', 'buyAndCancel') },
    // 409: the payment-failed consumer cancelled the order first
    expectedStatuses: [409],
    latency: {
      '/api/cart/items': DEFAULT_LATENCY,
      '/api/orders': CHECKOUT_LATENCY,
      '/api/orders/:id/status': DEFAULT_LATENCY,
    },
  },
  'double-submit': {
    traffic: { 'double-submit': arrivals(rate(20), '1m', 'submitTwice') },
    // 400 CART_EMPTY: the losing submit found the cart already taken
    expectedStatuses: [400],
    latency: {
      '/api/cart/items': DEFAULT_LATENCY,
      '/api/orders': CHECKOUT_LATENCY,
    },
  },
}

function selectedCase() {
  const selected = CASES[CASE]

  if (!selected) {
    throw new Error(
      `CONTENTION_CASE must be one of: ${Object.keys(CASES).join(', ')}`,
    )
  }

  return selected
}

const SELECTED = selectedCase()

http.setResponseCallback(
  http.expectedStatuses({ min: 200, max: 399 }, ...SELECTED.expectedStatuses),
)

export const options: Options = {
  scenarios: SELECTED.traffic,
  setupTimeout: '5m',
  summaryTrendStats: SUMMARY_TREND_STATS,
  thresholds: thresholds(SELECTED.latency),
}

interface ISetup {
  sessions: ISession[]
  admin: string
  bigCartOwner: string
}

// The seeded cart of user 10 holds products nobody else buys; products 1–1000 are the most popular
function fillBigCart() {
  const token = login(email(BIG_CART_USER))
  const products = Array.from({ length: BIG_CART_ITEMS }, (_, i) => i + 1)

  send({ method: 'DELETE', route: '/api/cart', token })

  for (let start = 0; start < products.length; start += CART_FILL_BATCH) {
    const responses = sendBatch(
      products.slice(start, start + CART_FILL_BATCH).map((product) => ({
        method: 'POST',
        route: '/api/cart/items',
        body: { productId: uuid('product', product), quantity: 1 },
        token,
      })),
    )

    if (responses.some((r) => r.status !== 201)) {
      throw new Error(`filling the cart of user ${BIG_CART_USER} failed`)
    }
  }

  return token
}

export function setup(): ISetup {
  return {
    sessions: loginUsers(USERS),
    admin: CASE === 'cancel-race' ? login('admin@stress.local') : '',
    bigCartOwner: CASE === 'big-cart' ? fillBigCart() : '',
  }
}

function addToCart(token: string, product: number) {
  const added = send({
    method: 'POST',
    route: '/api/cart/items',
    body: { productId: uuid('product', product), quantity: 1 },
    token,
  })

  return check(added, { 'item added': (r) => r.status === 201 })
}

function errorCode(response: RefinedResponse<ResponseType | undefined>) {
  try {
    return response.json('error')
  } catch {
    return undefined
  }
}

// A 502/504 from the gateway, or a checkout still running under the key, says nothing about the order yet
function outcomeUnknown(response: RefinedResponse<ResponseType | undefined>) {
  return (
    response.status === 502 ||
    response.status === 504 ||
    errorCode(response) === 'CHECKOUT_IN_PROGRESS'
  )
}

function checkout(token: string, paymentMethodId = 'pm_card_visa') {
  const request = {
    method: 'POST' as const,
    route: '/api/orders',
    body: { paymentMethodId },
    token,
    idempotencyKey: newIdempotencyKey(),
  }
  let order = send(request)

  for (
    let attempt = 1;
    attempt < RESOLVE_ATTEMPTS && outcomeUnknown(order);
    attempt++
  ) {
    sleep(RESOLVE_INTERVAL_S)
    order = send({ ...request, tags: { attempt: 'retry' } })
  }

  if (order.status === 201) placed.add(1)
  else if (errorCode(order) === 'INSUFFICIENT_STOCK') soldOut.add(1)
  else if (outcomeUnknown(order)) unresolved.add(1)
  else failed.add(1)

  check(order, {
    'order placed or sold out': (r) =>
      r.status === 201 || errorCode(r) === 'INSUFFICIENT_STOCK',
    'outcome known': (r) => !outcomeUnknown(r),
  })

  // A known failure, first answer or replay, comes only after the saga restored the cart, so clearing it now cannot be undone later; a leftover item would ride along in this user's next checkout
  if (order.status !== 201)
    send({ method: 'DELETE', route: '/api/cart', token })

  return order
}

function buy(token: string, products: number[]) {
  for (const product of products) {
    if (!addToCart(token, product)) {
      send({ method: 'DELETE', route: '/api/cart', token })

      return
    }
  }

  checkout(token)
}

export function buyHot({ sessions }: ISetup) {
  buy(vuSession(sessions).token, [HOT_PRODUCT])
}

export function buyPopular({ sessions }: ISetup) {
  buy(vuSession(sessions).token, [pickProduct()])
}

// Cart order is insertion order, and product-service locks the rows in cart order
export function buyCrossed({ sessions }: ISetup) {
  const { user, token } = vuSession(sessions)
  const products =
    user % 2 === 0 ? DEADLOCK_PRODUCTS : [...DEADLOCK_PRODUCTS].reverse()

  buy(token, products)
}

export function checkoutBigCart({ bigCartOwner }: ISetup) {
  const order = checkout(bigCartOwner)

  check(order, { 'big cart placed': (r) => r.status === 201 })
}

// Half the orders are declined, so the payment-failed consumer races the admin to cancel them
export function buyAndCancel({ sessions, admin }: ISetup) {
  const { token } = vuSession(sessions)

  if (!addToCart(token, pickProduct())) {
    send({ method: 'DELETE', route: '/api/cart', token })

    return
  }

  const paymentMethodId =
    Math.random() < 0.5 ? 'pm_card_visa' : 'pm_card_chargeDeclined'
  const order = checkout(token, paymentMethodId)

  if (order.status !== 201) return

  // The fake processor answers in 200–300 ms: cancels land before, during and after it
  sleep(Math.random() * 0.5)

  const cancelled = send({
    method: 'PATCH',
    route: '/api/orders/:id/status',
    params: { id: order.json('id') as string },
    body: { status: 'cancelled' },
    token: admin,
  })

  check(cancelled, {
    'cancelled, or already cancelled': (r) =>
      r.status === 200 || r.status === 409,
  })
}

export function submitTwice({ sessions }: ISetup) {
  const { token } = vuSession(sessions)

  if (!addToCart(token, pickProduct())) {
    send({ method: 'DELETE', route: '/api/cart', token })

    return
  }

  const submit = {
    method: 'POST' as const,
    route: '/api/orders',
    body: { paymentMethodId: 'pm_card_visa' },
    token,
  }
  // Two tabs, each with its own key: the cart's atomic checkout decides, not the key
  const responses = sendBatch([
    { ...submit, idempotencyKey: newIdempotencyKey() },
    { ...submit, idempotencyKey: newIdempotencyKey() },
  ])
  const statuses = responses.map((r) => r.status).sort((a, b) => a - b)

  placed.add(statuses.filter((s) => s === 201).length)

  check(statuses, {
    'one order, one CART_EMPTY': (s) => s[0] === 201 && s[1] === 400,
  })

  const cart = send({ method: 'GET', route: '/api/cart', token })

  check(cart, {
    'cart empty after': (r) => (r.json('items') as unknown[]).length === 0,
  })

  if (!statuses.includes(201))
    send({ method: 'DELETE', route: '/api/cart', token })
}

export const handleSummary = summary(`contention-${CASE}`)
