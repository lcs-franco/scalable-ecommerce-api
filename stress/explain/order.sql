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
SELECT * FROM orders WHERE user_id = :whale ORDER BY created_at DESC LIMIT 20 OFFSET 0;
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM orders WHERE user_id = :whale ORDER BY created_at DESC LIMIT 20 OFFSET 0;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*)::int FROM orders WHERE user_id = :whale;

\echo '### regular user history, page 1'
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM orders WHERE user_id = :regular ORDER BY created_at DESC LIMIT 20 OFFSET 0;

\echo '### admin list, page 1 (GET /api/orders as admin, 20M orders)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM orders ORDER BY created_at DESC LIMIT 20 OFFSET 0;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*)::int FROM orders;

\echo '### admin list, offset 1,000,000'
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM orders ORDER BY created_at DESC LIMIT 20 OFFSET 1000000;

\echo '### admin list by status (status=pending)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM orders WHERE status = 'pending' ORDER BY created_at DESC LIMIT 20 OFFSET 0;

\echo '### order by id with its items (GET /api/orders/:id)'
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM orders WHERE id = :order LIMIT 1;
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM order_items WHERE order_id = :order;
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM order_items WHERE order_id = :order;
