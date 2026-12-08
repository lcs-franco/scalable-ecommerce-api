import { check } from 'k6'
import type { Options } from 'k6/options'
import { login } from '../lib/auth.ts'
import { type IApiRequest, send } from '../lib/http.ts'
import { SUMMARY_TREND_STATS, summary } from '../lib/summary.ts'
import { DEFAULT_ERROR_RATE, DEFAULT_LATENCY } from '../lib/thresholds.ts'
import { email, uuid } from '../lib/world.ts'

// No load: one request at a time, so a slow case is slow because of the data alone
const ROUNDS = Number(__ENV.DATA_VOLUME_ROUNDS || 3)

interface ISessions {
  whale: string
  regular: string
  admin: string
}

interface ICase extends Omit<IApiRequest, 'token' | 'tags'> {
  as?: keyof ISessions
  pagesToWalk?: number
}

const CASES: Record<string, ICase> = {
  'list-page-1': {
    method: 'GET',
    route: '/api/products',
    query: { limit: 20 },
  },
  'list-walk-10k': {
    method: 'GET',
    route: '/api/products',
    query: { limit: 100 },
    pagesToWalk: 100,
  },
  'list-walk-1m': {
    method: 'GET',
    route: '/api/products',
    query: { limit: 100 },
    pagesToWalk: 10_000,
  },
  'monster-category': {
    method: 'GET',
    route: '/api/products',
    query: { limit: 20, categoryId: uuid('category', 0) },
  },
  'normal-category': {
    method: 'GET',
    route: '/api/products',
    query: { limit: 20, categoryId: uuid('category', 1) },
  },
  'product-by-id': {
    method: 'GET',
    route: '/api/products/:id',
    params: { id: uuid('product', 42) },
  },
  'whale-orders': {
    method: 'GET',
    route: '/api/orders',
    query: { limit: 20 },
    as: 'whale',
  },
  'regular-orders': {
    method: 'GET',
    route: '/api/orders',
    query: { limit: 20 },
    as: 'regular',
  },
  'admin-orders': {
    method: 'GET',
    route: '/api/orders',
    query: { limit: 20 },
    as: 'admin',
  },
  'order-by-id': {
    method: 'GET',
    route: '/api/orders/:id',
    params: { id: uuid('order', 0) },
    as: 'whale',
  },
  // Last: the gateway gives up after 10 s, but the query may keep running
  'search-common': {
    method: 'GET',
    route: '/api/products',
    query: { limit: 20, q: 'kakaka' },
  },
  'search-no-match': {
    method: 'GET',
    route: '/api/products',
    query: { limit: 20, q: 'zzzznomatch' },
  },
}

// DATA_VOLUME_CASES=list-page-1,whale-orders runs only those cases
function selectedCases() {
  const names = __ENV.DATA_VOLUME_CASES?.split(',') ?? Object.keys(CASES)
  const unknown = names.filter((name) => !(name in CASES))

  if (unknown.length > 0)
    throw new Error(`unknown cases: ${unknown.join(', ')}`)

  return names.map((name) => [name, CASES[name]] as const)
}

const SELECTED = selectedCases()

function caseThresholds() {
  const limits: Record<string, string[]> = {
    http_req_failed: [`rate<${DEFAULT_ERROR_RATE}`],
  }

  for (const [name] of SELECTED) {
    limits[`http_req_duration{case:${name}}`] = [`p(95)<${DEFAULT_LATENCY.p95}`]
  }

  return limits
}

export const options: Options = {
  scenarios: {
    'data-volume': {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: ROUNDS,
      maxDuration: '30m',
    },
  },
  summaryTrendStats: SUMMARY_TREND_STATS,
  thresholds: caseThresholds(),
}

export function setup(): ISessions {
  return {
    whale: login(email(0)),
    regular: login(email(500_000)),
    admin: login('admin@stress.local'),
  }
}

function walk(name: string, request: IApiRequest, pages: number) {
  let cursor: string | null = null

  for (let page = 0; page < pages; page++) {
    const query: IApiRequest['query'] = cursor
      ? { ...request.query, cursor }
      : request.query
    const response = send({ ...request, query })
    const ok = check(response, { [`${name} ok`]: (r) => r.status === 200 })

    cursor = ok ? (response.json('nextCursor') as string | null) : null

    if (!cursor) return
  }
}

export default function (sessions: ISessions) {
  for (const [name, { as, pagesToWalk = 1, ...request }] of SELECTED) {
    walk(
      name,
      { ...request, token: as && sessions[as], tags: { case: name } },
      pagesToWalk,
    )
  }
}

export const handleSummary = summary('data-volume')
