-- Runs in order_db after an attack (scripts/verify.sh) and reads the other databases through dblink.
-- Needs -v since=<run start> -v watched_initial=<stock of products 0–9 at start, '{100,52,…}'> -v poll=<bool>;
-- poll only prints whether the run settled.
\set ON_ERROR_STOP on

BEGIN;

CREATE EXTENSION dblink;

SELECT format('user=%s dbname=', current_user) AS conn \gset

CREATE TEMP TABLE run_orders AS
SELECT id, status::text FROM orders WHERE created_at >= :'since';

CREATE TEMP TABLE leftovers AS
SELECT db || '.outbox (unpublished)' AS what, n
FROM unnest('{user_db,order_db,payment_db}'::text[]) db
CROSS JOIN LATERAL dblink(:'conn' || db, 'SELECT count(*) FROM outbox WHERE published_at IS NULL') AS t(n bigint);

CREATE TEMP TABLE run_payments AS
SELECT * FROM dblink(:'conn' || 'payment_db', format(
  'SELECT order_id, status::text FROM payments WHERE order_id = ANY (%L::uuid[])',
  (SELECT coalesce(array_agg(id), '{}') FROM run_orders)
)) AS p(order_id uuid, status text);

\if :poll
-- A refund enqueues nothing, so an empty outbox does not mean payment-service has settled.
-- A payment confirmed before its order was cancelled stays confirmed until payment-service consumes the cancellation.
-- A checkout still in progress may yet compensate and restore stock.
SELECT NOT EXISTS (SELECT FROM run_orders WHERE status = 'pending')
   AND NOT EXISTS (SELECT FROM run_payments WHERE status IN ('pending', 'cancelling'))
   AND NOT EXISTS (SELECT FROM run_orders o JOIN run_payments p ON p.order_id = o.id
                   WHERE o.status = 'cancelled' AND p.status = 'confirmed')
   AND NOT EXISTS (SELECT FROM checkout_attempts WHERE status = 'in_progress' AND created_at >= :'since')
   AND NOT EXISTS (SELECT FROM leftovers WHERE n > 0) AS settled;
\else
CREATE TEMP TABLE watched AS
SELECT n - 1 AS product, md5('product:' || (n - 1))::uuid AS id, initial
FROM unnest(:'watched_initial'::int[]) WITH ORDINALITY AS t(initial, n);

CREATE TEMP TABLE stock AS
SELECT * FROM dblink(:'conn' || 'product_db', format($q$
  SELECT (SELECT count(*) FROM products WHERE stock < 0),
         (SELECT array_agg(p.stock ORDER BY n) FROM generate_series(0, 9) n
          JOIN products p ON p.id = md5('product:' || n)::uuid)
$q$)) AS t(negative bigint, watched_final integer[]);

CREATE TEMP TABLE watched_sold AS
SELECT w.product, w.initial, s.watched_final[w.product + 1] AS final,
       coalesce((SELECT sum(i.quantity) FROM order_items i JOIN run_orders o ON o.id = i.order_id
                 WHERE i.product_id = w.id AND o.status <> 'cancelled'), 0) AS sold
FROM watched w, stock s;

-- A paid order must have a confirmed payment, and a cancelled one must not keep one (payment-service refunds it).
-- A cancelled order's payment still pending or cancelling only shows up when the poll timed out: it has not settled.
CREATE TEMP TABLE payment_mismatches AS
SELECT o.status AS order_status, coalesce(p.status, 'none') AS payment_status, count(*) AS n
FROM run_orders o
LEFT JOIN run_payments p ON p.order_id = o.id
WHERE (o.status = 'paid' AND p.status IS DISTINCT FROM 'confirmed')
   OR (o.status = 'cancelled' AND p.status IN ('confirmed', 'pending', 'cancelling'))
GROUP BY 1, 2;

-- stock_restorations is the restore's idempotency ledger (never purged): one row per order whose stock came back
CREATE TEMP TABLE restorations AS
SELECT o.status, count(*) FILTER (WHERE r.order_id IS NOT NULL) AS restored, count(*) AS n
FROM run_orders o
LEFT JOIN dblink(:'conn' || 'product_db', format(
  'SELECT order_id FROM stock_restorations WHERE order_id = ANY (%L::uuid[])',
  (SELECT coalesce(array_agg(id), '{}') FROM run_orders)
)) AS r(order_id uuid) ON r.order_id = o.id
GROUP BY 1;

CREATE TEMP TABLE violations AS
SELECT format('%s products have negative stock', negative) AS violation FROM stock WHERE negative > 0
UNION ALL
SELECT format('product %s: initial %s - sold %s <> final %s', product, initial, sold, final)
FROM watched_sold WHERE initial - sold <> final
UNION ALL
SELECT format('%s %s orders with payment %s', n, order_status, payment_status) FROM payment_mismatches
UNION ALL
SELECT format('%s cancelled orders without their stock restored', n - restored)
FROM restorations WHERE status = 'cancelled' AND restored < n
UNION ALL
SELECT format('%s %s orders with their stock restored', restored, status)
FROM restorations WHERE status <> 'cancelled' AND restored > 0
UNION ALL
SELECT format('%s run orders are %s', count(*), status)
FROM run_orders WHERE status NOT IN ('paid', 'cancelled') GROUP BY status
UNION ALL
SELECT format('%s has %s rows', what, n) FROM leftovers WHERE n > 0;

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(violation, '; ') INTO bad FROM violations;
  ASSERT bad IS NULL, format('invariants violated: %s', bad);
END $$;

SELECT format('invariants ok: %s run orders', count(*)) AS result FROM run_orders \gset
\echo :result
\endif

ROLLBACK;
