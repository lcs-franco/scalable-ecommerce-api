# Stress investigation: data volume (no load)

Issue [#75](https://github.com/lcs-franco/scalable-ecommerce-api/issues/75). Question: what does the absurd dataset alone do to the read paths, before any traffic attack?

**Verdict: broken.** With no load at all, one client sending 36 requests one after another took `product-service` down for over 30 minutes. It did not recover until its queries were cancelled by hand. Every list read the API serves scans a whole table. Product search takes 4–5 minutes in Postgres. The gateway gives up after 10 s, but the query keeps running.

## Setup

- World: `SEED_SCALE=1`, restored from the `seed` snapshot on 2026-12-07: 5M products (3.8 GB heap, 11 GB with the TOASTed descriptions), 20M orders, ~60M order items.
- Limits: Postgres 2 CPUs / 2 GB (page cache included), every service 0.5 CPU / 256 MB, gateway upstream timeout 10 s. Postgres runs with its defaults: `shared_buffers` 128 MB, `work_mem` 4 MB, `max_parallel_workers_per_gather` 2, JIT on.
- Indexes: only the primary keys (`products`, `categories`, `orders`, `order_items`), plus `categories.name` and the outbox's.
- Machine: 12 cores, 14 GB RAM, local SSD.

## Method

The latency limit is set before the run: p95 < 500 ms per case (`DEFAULT_LATENCY`), errors < 1%.

- `stress/scripts/explain.sh` runs `stress/explain/{product,order}.sql`: each read query, written as Drizzle builds it, under `EXPLAIN (ANALYZE, BUFFERS)`. Each heavy query runs twice to see what the cache saves. Output goes to `stress/results/explain-<db>-<timestamp>.txt`.
- `stress/scenarios/data-volume.ts` (k6, 1 VU, one request at a time) times the same cases through the gateway. Each case is tagged `case:<name>`. `DATA_VOLUME_CASES` picks cases and `DATA_VOLUME_ROUNDS` sets the repeats.
  - Full run: `SEED_SCALE=1 stress/scripts/attack.sh data-volume -e DATA_VOLUME_ROUNDS=3`.
  - Isolated runs: one case per k6 run, waiting before each run until `product_db` and `order_db` have no active query.

## Results

Times in Postgres come from `EXPLAIN ANALYZE`, first run. "Gateway" is the k6 median of the isolated run, with the case alone on an idle database.

| Case                                 | Postgres             | Gateway     | Plan                                                                              |
| ------------------------------------ | -------------------- | ----------- | --------------------------------------------------------------------------------- |
| `GET /api/products` (page 1)         | 3.8 s + 0.96 s count | 4.6 s       | Parallel Seq Scan of 5M rows, top-N heapsort; count by Index Only Scan (PK)       |
| `?offset=10000`                      | 48.5 s               | 504 at 10 s | external merge sort of all 5M rows, 3.6 GB of temp files                          |
| `?offset=1000000`                    | 52.1 s               | 504 at 10 s | same                                                                              |
| `?categoryId=` normal (3k products)  | 2.9 s + 2.9 s count  | 4.3 s       | Seq Scan, 99.9% of rows filtered out                                              |
| `?categoryId=` monster (2M products) | 3.2 s + 3.0 s count  | 3.4 s       | Seq Scan                                                                          |
| `?q=kakaka` (in every description)   | 291 s + 261 s count  | 504 at 10 s | Parallel Seq Scan, 12.4M buffers (~99 GB) read, 1.5M of them from disk            |
| `?q=zzzznomatch` (no match)          | 253 s                | 504 at 10 s | same, 0 rows                                                                      |
| `GET /api/products/:id`              | 0.9 ms               | 4.8 ms      | PK                                                                                |
| `GET /api/orders` whale (50k orders) | 1.9 s + 1.9 s count  | 2.7 s       | Seq Scan of 20M orders                                                            |
| `GET /api/orders` regular user       | 1.9 s                | 2.7 s       | same                                                                              |
| `GET /api/orders` admin (page 1)     | 2.3 s + 2.0 s count  | 4.3 s       | Seq Scan, top-N heapsort                                                          |
| `GET /api/orders` admin, offset 1M   | 25.6 s               | not run     | external merge sort, 1.7 GB of temp files                                         |
| `GET /api/orders?status=pending`     | 1.9 s                | not run     | Seq Scan                                                                          |
| `GET /api/orders/:id`                | 0.7 ms + 4.1 s items | 4.0 s       | order by PK; its items by Seq Scan of ~60M `order_items` (no index on `order_id`) |

JIT compilation adds 0.6–0.8 s to every large scan (`JIT: Timing … Total 829 ms` on the product list).

### The cascade: no load, no recovery

The full run sends the 12 cases three times in a row: 36 requests, never more than one open at a time from k6. 34 of them came back as gateway `504` at 10.5 s, including `GET /api/products/:id` (0.9 ms in Postgres) and `GET /api/orders/:id`. The sequence:

1. A slow listing (`offset=10000`, 48 s) passes the gateway's 10 s timeout. The gateway answers 504 and closes its connection. `product-service` does not notice and keeps waiting for the query. Postgres keeps running it.
2. `ProductService.list` runs its `SELECT` and its `count(*)` in parallel, so every listing holds **two** of the pool's 10 connections (node-postgres default `max`). After five slow requests, the pool is full of work nobody is waiting for.
3. Every later request queues for a pool connection, `GET /products/:id` included. It waits behind queries that take minutes, and times out at the gateway too. The searches (4–5 min each, ~10 CPU-minutes) pin Postgres at its 2-CPU limit (205% in `docker stats`), which slows `order_db` as well: the order cases timed out the same way.
4. When a query ends, its pool slot goes to the next queued request, which the gateway abandoned long ago. 22 of the 24 `/products` requests were still open in `product-service` 25 minutes after k6 stopped. `pg_stat_activity` showed 10–11 active queries on `product_db` the whole time, the oldest 31 minutes old at 21:09 (k6 ended at 20:42).
5. Restarting `product-service` did not stop them. Postgres only notices a client is gone when it tries to send the result (`client_connection_check_interval` is 0 by default). The 10 queries kept running until `pg_cancel_backend`. Their log lines read "canceling statement due to user request", then "connection to client lost".

The isolated runs show the same effect at small scale: after a single `offset=10000` request, Postgres was busy for another 2 minutes, and after a single search for another 10 minutes.

## Hypotheses

| Hypothesis                                                                  | Verdict                                    | Evidence                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Product search (`ILIKE '%term%'` on name and description) is a full scan    | **Confirmed**                              | 253–291 s per query, two queries per request (list + count). The cost is reading and decompressing 11 GB of TOASTed descriptions, CPU-bound at 2 CPUs. A word found in every row and a word in none cost the same.                                                                                                                                   |
| Deep `OFFSET` pagination degrades linearly with page depth                  | **Refuted: a cliff, not a slope**          | Page 1: 3.8 s. Offset 10,000: 48.5 s. Offset 1,000,000: 52.1 s. The top-N heapsort keeps `offset + limit` rows in `work_mem` (4 MB). At ~700 B a row it overflows after a few thousand rows, and Postgres switches to a full external sort of all 5M rows (3.6 GB of temp files). Orders: 2.3 s to 25.6 s the same way.                              |
| Listing the monster category (2M products) is slow without an index         | **Confirmed, and so is every category**    | Monster 3.2 s, normal (3k products) 2.9 s: both scan all 5M rows. The size of the category barely matters. The missing index does.                                                                                                                                                                                                                   |
| A whale's order history is slow; no index on `orders.user_id`               | **Confirmed, for every user**              | Whale (50k orders) and a user with ~15 orders: both 1.9 s + 1.9 s count, Seq Scan of 20M rows.                                                                                                                                                                                                                                                       |
| `COUNT(*)` for pagination totals dominates response time                    | **Refuted as stated; it doubles the cost** | It runs in parallel with the `SELECT`, so latency is max(select, count), not the sum. Unfiltered it is the cheap one (0.96 s, Index Only Scan on the PK). Filtered it costs as much as the `SELECT` itself. Its real cost is two pool connections and twice the database work per request, which is what turns slow queries into a pool-wide outage. |
| Hot data no longer fits in the Postgres cache and latency changes character | **Confirmed**                              | The second run of every heavy query is no faster: `shared read` ~482k pages (3.7 GB) both times for the product list, ~271k for orders. The `products` heap (3.8 GB) and `orders` (2.1 GB) exceed the container's 2 GB, page cache included. Every list request is a disk-speed scan.                                                                |
| Parallel plans hit Docker's 64 MB `/dev/shm` (comment of 2026-10-30)        | **Refuted at this concurrency**            | Up to 7 parallel workers ran at once during the cascade with no `could not resize shared memory segment`. Large sorts spill to temp files on disk, not to `/dev/shm`. To check again under load (#78).                                                                                                                                               |
| _Surprise:_ `GET /api/orders/:id` scans every order item                    | **Found**                                  | 4.1 s per call: no index on `order_items.order_id`, so every order detail reads ~60M rows. Also on the write path: cancellation and stock restoration read items by `order_id`.                                                                                                                                                                      |
| _Surprise:_ an abandoned query keeps the pool and the CPU                   | **Found**                                  | See [the cascade](#the-cascade-no-load-no-recovery). The gateway's timeout protects the client, not the database.                                                                                                                                                                                                                                    |

## Findings

Each confirmed problem has its own `bug` issue (fix, regression test, re-run of this attack). The baseline is what a fix is measured against. The "After" column is filled in when the fix lands.

| Problem                                                  | Issue                                                                   | Baseline (this run)                                                          | After                                                                                                                            |
| -------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Abandoned queries hold the pool and Postgres after a 504 | [#116](https://github.com/lcs-franco/scalable-ecommerce-api/issues/116) | 34/36 sequential requests → 504; `product-service` down 30+ min, no recovery | each slow request: one 503 at 8.0 s; fast cases unaffected; Postgres idle 1 s after k6 ([details](#after-116-statement-timeout)) |
| No secondary indexes: every list read scans its table    | [#117](https://github.com/lcs-franco/scalable-ecommerce-api/issues/117) | product list 4.6 s, category 4.3 s, user orders 2.7 s, order detail 4.0 s    | product list 0.86 s (count), category 10 ms, user orders 7–15 ms, order detail 7 ms ([details](#after-117-indexes))              |
| Product search scans every description                   | [#118](https://github.com/lcs-franco/scalable-ecommerce-api/issues/118) | 253–291 s in Postgres per query, always 504 at the gateway                   | common word 28 ms; no-match 221 ms ([details](#after-118-full-text-search))                                                      |
| OFFSET pagination falls off a cliff                      | [#119](https://github.com/lcs-franco/scalable-ecommerce-api/issues/119) | products offset 10k: 48.5 s, 1M: 52.1 s; orders offset 1M: 25.6 s            | page 1 44 ms; deep pages ~36 ms each at any depth, row 1M included ([details](#after-119-keyset-pagination))                     |

### After #117: indexes

Re-run on 2026-12-08 with the indexes of [#121](https://github.com/lcs-franco/scalable-ecommerce-api/pull/121), same world and limits, no restore since the baseline. k6: `DATA_VOLUME_ROUNDS=3`, only the cases the indexes touch, run together (no other load).

| Case               | Gateway before | Gateway after | Page query in Postgres after                                       |
| ------------------ | -------------- | ------------- | ------------------------------------------------------------------ |
| `normal-category`  | 4.3 s          | 10 ms         | Index Scan on `(category_id, created_at, id)`                      |
| `whale-orders`     | 2.7 s          | 15 ms         | 0.4 ms, Index Scan on `orders (user_id, created_at DESC, id DESC)` |
| `regular-orders`   | 2.7 s          | 7 ms          | same index                                                         |
| `order-by-id`      | 4.0 s          | 7 ms          | items by `order_items (order_id)`                                  |
| `product-by-id`    | 4.8 ms         | 5.8 ms        | PK (unchanged)                                                     |
| `monster-category` | 3.4 s          | 403 ms        | Index Scan; the time left is the filtered count of 2M rows         |
| `list-page-1`      | 4.6 s          | 857 ms        | 0.5 ms, Index Only Scan; the count of 5M rows takes 1.0 s          |
| `admin-orders`     | 4.3 s          | 2.07 s        | 3 ms, Index Scan; the count of 20M orders takes 2.2 s (Seq Scan)   |

Every page query now reads its index. What is still over the 500 ms limit is the `count(*)` that runs beside it for `total`, which [#119](https://github.com/lcs-franco/scalable-ecommerce-api/issues/119) removes. With the indexes, `offset=10000` takes 2.5 s at the gateway (an index walk of 10k entries plus the count) instead of 48.5 s; `offset=1000000` still passes 8 s.

Index builds, timed one by one with `CREATE INDEX` in a rolled-back transaction (warm cache, Postgres at 2 CPUs):

| Index                                        | Build  | Size   |
| -------------------------------------------- | ------ | ------ |
| `products (created_at, id)`                  | 7.5 s  | 193 MB |
| `products (category_id, created_at, id)`     | 12.1 s | 281 MB |
| `orders (user_id, created_at DESC, id DESC)` | 27.9 s | 1.1 GB |
| `orders (created_at DESC, id DESC)`          | 22.8 s | 772 MB |
| `orders (status, created_at DESC, id DESC)`  | 28.7 s | 946 MB |
| `order_items (order_id)`                     | 50.6 s | 1.0 GB |

The migration runs when the service boots. `product-service` was healthy 26 s after its container started; `order-service` took 2 min 12 s and was marked `unhealthy` at 62 s (healthcheck `start_period` 10 s + 10 retries × 5 s), then `healthy` when the migration ended. The `seed` snapshot predates the indexes, so every `restore.sh` builds them again at boot.

### After #118: full-text search

Re-run on 2026-12-08 with [#125](https://github.com/lcs-franco/scalable-ecommerce-api/pull/125) on top of #116, #117 and #119: `DATA_VOLUME_ROUNDS=3`, the two search cases. Search is now `to_tsvector('simple', name || ' ' || description) @@ websearch_to_tsquery('simple', q)`, served by a GIN expression index.

| Case                       | Baseline (`ILIKE`) | Full-text only | Full-text + fallback |
| -------------------------- | ------------------ | -------------- | -------------------- |
| `search-common` (`kakaka`) | 291 s              | 40 ms          | 28 ms                |
| `search-no-match`          | 253 s              | 503 at 8 s     | 221 ms               |

Postgres has two plans for `… ORDER BY created_at, id LIMIT n` with a full-text filter. Walking the `created_at` index and computing `to_tsvector` per row stops after `n` matches: instant for a common word, a scan of all 5M products for a word that matches nothing. The GIN index finds a rare word at once (14 ms with the plan forced) but has to sort millions of rows for a common one. The planner picks by its estimate of matching rows, and for a word missing from the column statistics it assumes 0.5% of the table (25k rows), which always favours the walk. The seed's vocabulary is 500 words, all frequent, so every unknown word gets that estimate. `ANALYZE products` (24 s) fixed the estimate for `kakaka` (5M) but not for unknown words.

So search tries the walk first, inside a savepoint with a 200 ms `statement_timeout`, and on a timeout retries with `enable_indexscan = off`, which leaves the GIN bitmap. The two regimes are complementary: a walk that outlives 200 ms means a rare word, and a rare word has few rows to sort.

The GIN index (1.8 GB) took 1 h 06 min to build at full scale. The migration runs at boot, so `product-service` stayed `unhealthy` and product writes were blocked for that hour; retake the `seed` snapshot after merging.

### After #119: keyset pagination

Re-run on 2026-12-08 with [#124](https://github.com/lcs-franco/scalable-ecommerce-api/pull/124) on top of #116 and #117: `DATA_VOLUME_ROUNDS=1`, only the list cases. Lists now take `?cursor=` and answer `{ items, nextCursor }`: no `offset`, no `total`, no `count(*)`. The deep-offset cases became walks: `list-walk-10k` follows `nextCursor` for 100 pages and `list-walk-1m` for 10,000 pages, at `limit=100` (the baseline used `limit=20`, so compare per page, not per row). 10,109 requests, none failed.

| Case                              | Baseline | After #117 | After #119                |
| --------------------------------- | -------- | ---------- | ------------------------- |
| `list-page-1`                     | 4.6 s    | 857 ms     | 44 ms                     |
| `admin-orders`                    | 4.3 s    | 2.07 s     | 8 ms                      |
| `monster-category`                | 3.4 s    | 403 ms     | 12 ms                     |
| `normal-category`                 | 4.3 s    | 10 ms      | 8 ms                      |
| `whale-orders`                    | 2.7 s    | 15 ms      | 29 ms                     |
| `regular-orders`                  | 2.7 s    | 7 ms       | 9 ms                      |
| Page at row 10k (`offset=10000`)  | 48.5 s   | 2.5 s      | 49 ms per page (median)   |
| Page at row 1M (`offset=1000000`) | 52.1 s   | > 8 s      | 36 ms per page, p95 83 ms |

Without the count, the 1–2 s floor of every unfiltered page is gone, and a page near row 1M costs what page 1 costs.

### After #116: statement timeout

Re-run on 2026-12-08 with [#122](https://github.com/lcs-franco/scalable-ecommerce-api/pull/122) on top of the #117 indexes: `SEED_SCALE=1 stress/scripts/attack.sh data-volume -e DATA_VOLUME_ROUNDS=3`, all 12 cases, 36 requests one at a time, `pg_stat_activity` sampled every 2 s.

|                                                | Baseline                              | #122 first try         | #122 final                     |
| ---------------------------------------------- | ------------------------------------- | ---------------------- | ------------------------------ |
| Slow request (search, `offset=1000000`)        | 504 at 10.5 s                         | 60 s, k6's own timeout | 503 `QUERY_TIMEOUT` at 8.0 s   |
| `product-service` calls per slow request       | 1, its query kept running for minutes | 11                     | 1                              |
| Fast cases (`product-by-id`, `order-by-id`, …) | 504, behind the abandoned queries     | 7–50 ms                | 7–50 ms                        |
| Active queries on `product_db` after k6 stops  | 10–11 for 30+ min                     | 4–7, idle ~15 s later  | none at the first sample (1 s) |

The 9 failures of the final run are the 3 slow cases × 3 rounds, each a single 503. They stay slow until #118 and #119; #116 only keeps them from taking the rest down.

The first try exposed the gateway: `@fastify/reply-from` retries a GET that gets a 503 up to 10 times (`maxRetriesOn503`, default 10, and `0` falls back to 10). Each retry ran the 8 s query again, about 88 s of Postgres per abandoned request instead of 8 s, and the gateway's 10 s timeout never fired because every attempt ended before it. The gateway now disables reply-from's retries (`retryDelay: () => null`).

`client_connection_check_interval=10s`: a `SELECT pg_sleep(120)` whose client container was killed was gone from `pg_stat_activity` 7 s later.

## Reproduce

```bash
stress/scripts/restore.sh
SEED_SCALE=1 docker compose -f stress/compose.yaml up -d && docker wait ecommerce-stress-stress-seed-1
stress/scripts/explain.sh
SEED_SCALE=1 stress/scripts/attack.sh data-volume -e DATA_VOLUME_ROUNDS=3
SEED_SCALE=1 stress/scripts/attack.sh data-volume -e DATA_VOLUME_CASES=list-page-1 -e DATA_VOLUME_ROUNDS=3
```

A run with a search or a deep offset leaves queries behind. Watch `pg_stat_activity` and cancel them, or the next run measures their load:

```bash
docker compose -f stress/compose.yaml exec -T postgres psql -U ecommerce -d product_db -c \
  "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE datname = 'product_db' AND state = 'active' AND pid <> pg_backend_pid()"
```
