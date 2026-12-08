-- EXPLAIN (ANALYZE, BUFFERS) of every product_db read the API serves, as ProductService builds it.
-- Each query runs twice: the second run shows what the page cache saves.
\set ON_ERROR_STOP on
\timing on

SET statement_timeout = '10min';

\set monster '''' :monster_category ''''
\set normal '''' :normal_category ''''
\set product '''' :product_id ''''

\echo '### list, page 1 (GET /api/products?limit=20)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at,
  to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
FROM products p LEFT JOIN categories c ON p.category_id = c.id
ORDER BY p.created_at, p.id LIMIT 21;
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at,
  to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
FROM products p LEFT JOIN categories c ON p.category_id = c.id
ORDER BY p.created_at, p.id LIMIT 21;

-- The cursor of row 1,000,000, read outside EXPLAIN: a client gets it from the previous page
SELECT created_at AS deep_created_at, id AS deep_id
FROM products ORDER BY created_at, id OFFSET 1000000 LIMIT 1 \gset
\set deep_created_at '''' :deep_created_at ''''
\set deep_id '''' :deep_id ''''

\echo '### list, page after row 1,000,000 (cursor walk)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at,
  to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
FROM products p LEFT JOIN categories c ON p.category_id = c.id
WHERE (p.created_at, p.id) > (:deep_created_at::timestamptz, :deep_id::uuid)
ORDER BY p.created_at, p.id LIMIT 21;

\echo '### monster category, page 1'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at,
  to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
FROM products p LEFT JOIN categories c ON p.category_id = c.id
WHERE p.category_id = :monster
ORDER BY p.created_at, p.id LIMIT 21;

\echo '### normal category, page 1'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at,
  to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
FROM products p LEFT JOIN categories c ON p.category_id = c.id
WHERE p.category_id = :normal
ORDER BY p.created_at, p.id LIMIT 21;

\echo '### search, word in every description (q=kakaka)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at,
  to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
FROM products p LEFT JOIN categories c ON p.category_id = c.id
WHERE to_tsvector('simple', p.name || ' ' || p.description) @@ websearch_to_tsquery('simple', 'kakaka')
ORDER BY p.created_at, p.id LIMIT 21;

\echo '### search, no match (q=zzzznomatch)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at,
  to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
FROM products p LEFT JOIN categories c ON p.category_id = c.id
WHERE to_tsvector('simple', p.name || ' ' || p.description) @@ websearch_to_tsquery('simple', 'zzzznomatch')
ORDER BY p.created_at, p.id LIMIT 21;

\echo '### product by id (GET /api/products/:id)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at
FROM products p LEFT JOIN categories c ON p.category_id = c.id
WHERE p.id = :product LIMIT 1;
