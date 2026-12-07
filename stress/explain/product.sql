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
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at
FROM products p LEFT JOIN categories c ON p.category_id = c.id
ORDER BY p.created_at LIMIT 20 OFFSET 0;
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at
FROM products p LEFT JOIN categories c ON p.category_id = c.id
ORDER BY p.created_at LIMIT 20 OFFSET 0;

\echo '### list, offset 1,000,000'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at
FROM products p LEFT JOIN categories c ON p.category_id = c.id
ORDER BY p.created_at LIMIT 20 OFFSET 1000000;

\echo '### count for the list total'
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*)::int FROM products;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*)::int FROM products;

\echo '### monster category, page 1'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at
FROM products p LEFT JOIN categories c ON p.category_id = c.id
WHERE p.category_id = :monster
ORDER BY p.created_at LIMIT 20 OFFSET 0;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*)::int FROM products WHERE category_id = :monster;

\echo '### normal category, page 1'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at
FROM products p LEFT JOIN categories c ON p.category_id = c.id
WHERE p.category_id = :normal
ORDER BY p.created_at LIMIT 20 OFFSET 0;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*)::int FROM products WHERE category_id = :normal;

\echo '### search, word in every description (q=kakaka)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at
FROM products p LEFT JOIN categories c ON p.category_id = c.id
WHERE p.name ILIKE '%kakaka%' OR p.description ILIKE '%kakaka%'
ORDER BY p.created_at LIMIT 20 OFFSET 0;
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*)::int FROM products WHERE name ILIKE '%kakaka%' OR description ILIKE '%kakaka%';

\echo '### search, no match (q=zzzznomatch)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at
FROM products p LEFT JOIN categories c ON p.category_id = c.id
WHERE p.name ILIKE '%zzzznomatch%' OR p.description ILIKE '%zzzznomatch%'
ORDER BY p.created_at LIMIT 20 OFFSET 0;

\echo '### product by id (GET /api/products/:id)'
EXPLAIN (ANALYZE, BUFFERS)
SELECT p.id, p.name, p.description, p.price, p.stock, p.category_id, c.name, p.created_at, p.updated_at
FROM products p LEFT JOIN categories c ON p.category_id = c.id
WHERE p.id = :product LIMIT 1;
