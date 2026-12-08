-- EXPLAIN (ANALYZE, BUFFERS) of every order_db read the API serves, as OrderService builds it.
-- Each query runs twice: the second run shows what the page cache saves.
\set ON_ERROR_STOP on
\timing on

SET statement_timeout = '10min';

\set whale '''' :whale_id ''''
\set regular '''' :regular_id ''''
\set order '''' :order_id ''''

\echo '### whale history, page 1 (GET /api/orders as user 0, 50k orders)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') FROM orders WHERE user_id = :whale ORDER BY created_at DESC, id DESC LIMIT 21;
EXPLAIN (ANALYZE, BUFFERS)
SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') FROM orders WHERE user_id = :whale ORDER BY created_at DESC, id DESC LIMIT 21;

\echo '### regular user history, page 1'
EXPLAIN (ANALYZE, BUFFERS)
SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') FROM orders WHERE user_id = :regular ORDER BY created_at DESC, id DESC LIMIT 21;

\echo '### admin list, page 1 (GET /api/orders as admin, 20M orders)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') FROM orders ORDER BY created_at DESC, id DESC LIMIT 21;

-- The cursor of row 1,000,000, read outside EXPLAIN: a client gets it from the previous page
SELECT created_at AS deep_created_at, id AS deep_id
FROM orders ORDER BY created_at DESC, id DESC OFFSET 1000000 LIMIT 1 \gset
\set deep_created_at '''' :deep_created_at ''''
\set deep_id '''' :deep_id ''''

\echo '### admin list, page after row 1,000,000 (cursor walk)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') FROM orders
WHERE (created_at, id) < (:deep_created_at::timestamptz, :deep_id::uuid)
ORDER BY created_at DESC, id DESC LIMIT 21;

\echo '### admin list by status (status=pending)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') FROM orders WHERE status = 'pending' ORDER BY created_at DESC, id DESC LIMIT 21;

\echo '### order by id with its items (GET /api/orders/:id)'
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM orders WHERE id = :order LIMIT 1;
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM order_items WHERE order_id = :order;
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM order_items WHERE order_id = :order;
