#!/bin/sh
# explain.sh: EXPLAIN (ANALYZE, BUFFERS) of the API's read queries against the seeded world,
# written to results/explain-<db>-<timestamp>.txt
set -eu

cd "$(dirname "$0")/.."

compose='docker compose -f compose.yaml'
stamp=$(date -u +%Y-%m-%dT%H-%M-%SZ)

mkdir -p results

explain() {
  db=$1
  shift
  out="results/explain-$db-$stamp.txt"

  $compose exec -T postgres sh -c 'psql -X -U "$POSTGRES_USER" "$@"' sh -d "${db}_db" "$@" -f - \
    < "explain/$db.sql" | tee "$out"
  echo "written to $out" >&2
}

explain product \
  -v monster_category="$(printf %s 'category:0' | md5sum | cut -c1-32)" \
  -v normal_category="$(printf %s 'category:1' | md5sum | cut -c1-32)" \
  -v product_id="$(printf %s 'product:42' | md5sum | cut -c1-32)"

explain order \
  -v whale_id="$(printf %s 'user:0' | md5sum | cut -c1-32)" \
  -v regular_id="$(printf %s 'user:500000' | md5sum | cut -c1-32)" \
  -v order_id="$(printf %s 'order:1234567' | md5sum | cut -c1-32)"
