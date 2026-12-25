#!/usr/bin/env bash
# Concurrency tests: many real PostgreSQL sessions race for the same rows, and the outcome must match the
# invariant exactly. Run by `db/validate.sh --concurrency` after the schemas and invariant tests, against
# the same throwaway container. It creates its own tenant and fixtures.
#
# Every race starts the same way: a holder session takes an exclusive advisory lock, all workers queue on a
# shared lock of the same key, and the holder releases it. The workers then run at the same instant, which
# is what makes a missing lock visible. Workers run inside the container, so no per-process docker overhead
# spreads them out.
set -euo pipefail

NAME="$1"
WORKERS="${CONCURRENCY_WORKERS:-40}"
fails=0

# Every session carries a tenant context (PGOPTIONS), as real callers do: SECURITY DEFINER paths run as
# svc_owner, which is subject to RLS, so without it they would see no rows.
sql() {  # db sql [tenant]
  docker exec -e PGOPTIONS="-c app.tenant_id=${3:-$T}" "$NAME" psql -U postgres -d "$1" -v ON_ERROR_STOP=1 -qtAX -c "$2"
}

# race db template [tenant] — the SQL each worker runs; {i} becomes the worker number (1..WORKERS).
# Prints "<successes> <failures> <deadlocks> <out-of-stock errors>".
race() {  # db template [tenant]
  docker exec -i -e DB="$1" -e N="$WORKERS" -e TMPL="$2" -e PGOPTIONS="-c app.tenant_id=${3:-$T}" "$NAME" bash -s <<'EOS'
set -u
dir=$(mktemp -d)
psql -U postgres -d "$DB" -qtAX -c "select pg_advisory_lock(424242)" -c "select pg_sleep(1.5)" >/dev/null &
sleep 0.5
for i in $(seq 1 "$N"); do
  q="${TMPL//\{i\}/$i}"
  ( psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -qtAX \
      -c "select pg_advisory_lock_shared(424242)" -c "select pg_advisory_unlock_shared(424242)" -c "$q" \
      >/dev/null 2>"$dir/$i.err"; echo $? > "$dir/$i.rc" ) &
done
wait
ok=0; bad=0; dl=0; oos=0
for i in $(seq 1 "$N"); do
  if [ "$(cat "$dir/$i.rc")" = 0 ]; then ok=$((ok+1)); else bad=$((bad+1)); fi
  if grep -q 'deadlock detected' "$dir/$i.err"; then dl=$((dl+1)); fi
  if grep -q 'out of stock' "$dir/$i.err"; then oos=$((oos+1)); fi
done
rm -rf "$dir"
echo "$ok $bad $dl $oos"
EOS
}

check() {  # label actual expected
  if [[ "$2" == "$3" ]]; then
    echo "PASS race   $1  [$2]"
  else
    echo "FAIL race   $1  [got $2, expected $3]"; fails=$((fails+1))
  fi
}

uid() { echo "00000000-0000-7000-8000-$1"; }   # 12 hex digits
# The races use their own tenant and fixtures, so they do not depend on what the invariant tests created.
T=00000000-0000-7000-8000-00000000000d
M=$(uid 00000000d0a1)       # merchant
PSP=$(uid 00000000d0d1)     # card provider account
SRC=$(uid 00000000d0d9)     # first-party order source
LOC=$(uid 00000000d101)     # stock location
IMP=$(uid 00000000d0f1)     # import that brought the race order in

for db in inventory pricing payments ingestion checkout orders fulfilment support; do
  sql "$db" "INSERT INTO replica_merchants VALUES ('$T', '$M', 'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, '$(uid 00000000d0e1)', now())"
done
for db in payments ingestion; do
  sql "$db" "INSERT INTO replica_provider_accounts VALUES ('$T', '$PSP', '$M', 'stripe', 'psp', 'BDT', 'UTC', 'active', 1, '$(uid 00000000d0e2)', now())"
done
sql ingestion "
  INSERT INTO replica_provider_accounts VALUES ('$T', '$SRC', '$M', 'commerceos', 'order_source', NULL, NULL, 'active', 1, '$(uid 00000000d0e3)', now());
  SELECT ensure_monthly_partitions('orders', 'timestamptz', '2026-12-01', 1);" >/dev/null
sql inventory "
  SELECT ensure_monthly_partitions('stock_movements', 'timestamptz', date_trunc('month', now())::date, 1);
  INSERT INTO stock_locations (tenant_id, id, merchant_id, code, name, kind, country)
    VALUES ('$T', '$LOC', '$M', 'RACE-1', 'Race warehouse', 'warehouse', 'BD');" >/dev/null

# ---------------------------------------------------------------------------
# inventory: no oversell (INV-STK-1) — 10 units, WORKERS shoppers each reserving 1
# ---------------------------------------------------------------------------
sql inventory "
  INSERT INTO stock_items (tenant_id, id, merchant_id, variant_id, location_id) VALUES
    ('$T', '$(uid 00000000c301)', '$M', '$(uid 00000000c3f1)', '$LOC'),
    ('$T', '$(uid 00000000c302)', '$M', '$(uid 00000000c3f2)', '$LOC'),
    ('$T', '$(uid 00000000c303)', '$M', '$(uid 00000000c3f3)', '$LOC');
  INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, actor) VALUES
    ('$T', '$(uid 00000000c301)', 'receive', 10, 'race'),
    ('$T', '$(uid 00000000c302)', 'receive', 1000, 'race'),
    ('$T', '$(uid 00000000c303)', 'receive', 1000, 'race');"
read -r ok bad dl oos < <(race inventory "
  SELECT inventory_reserve('$T', '$M', 'checkout:00000000-0000-7000-8000-' || lpad('{i}', 12, '0'),
    '[{\"stock_item_id\": \"$(uid 00000000c301)\", \"quantity\": 1}]', now() + interval '15 minutes', 'race')")
check "INV-STK-1 $WORKERS shoppers race for 10 units: exactly 10 reservations succeed" "$ok" 10
check "INV-STK-1 every other shopper got OUT_OF_STOCK, not another error" "$oos" "$((WORKERS - 10))"
check "INV-STK-1 reserved/on_hand after the race" \
  "$(sql inventory "SELECT reserved || '/' || on_hand FROM stock_items WHERE id = '$(uid 00000000c301)'")" "10/10"

# ---------------------------------------------------------------------------
# inventory: fixed lock order (STK-1) — two-line reservations given in opposite orders never deadlock
# ---------------------------------------------------------------------------
A="{\"stock_item_id\": \"$(uid 00000000c302)\", \"quantity\": 1}"
B="{\"stock_item_id\": \"$(uid 00000000c303)\", \"quantity\": 1}"
read -r ok bad dl oos < <(race inventory "
  SELECT inventory_reserve('$T', '$M', 'order:00000000-0000-7000-8000-' || lpad('{i}', 12, '0'),
    (CASE {i} % 2 WHEN 0 THEN '[$A, $B]' ELSE '[$B, $A]' END)::jsonb, NULL, 'race')")
check "STK-1 $WORKERS two-line reservations in opposite orders: all succeed" "$ok" "$WORKERS"
check "STK-1 deadlocks" "$dl" 0

# ---------------------------------------------------------------------------
# inventory: a cancellation races shipments of the same confirmed reservation (INV-O-4) — half the
# workers cancel the order, half ship one unit each. Never both: released with nothing shipped, or shipped
# and still confirmed.
# ---------------------------------------------------------------------------
CXL_ORDER=$(uid 00000000c3d1)
sql inventory "
  INSERT INTO stock_items (tenant_id, id, merchant_id, variant_id, location_id)
    VALUES ('$T', '$(uid 00000000c304)', '$M', '$(uid 00000000c3f4)', '$LOC');
  INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, actor)
    VALUES ('$T', '$(uid 00000000c304)', 'receive', $((WORKERS * 2)), 'race');
  -- A second, unrelated hold on the same item, so reserved >= 0 cannot stand in for the reservation lock.
  SELECT inventory_reserve('$T', '$M', 'order:$(uid 00000000c3d2)',
    '[{\"stock_item_id\": \"$(uid 00000000c304)\", \"quantity\": $WORKERS}]', NULL, 'race');
  SELECT inventory_confirm('$T', inventory_reserve('$T', '$M', 'checkout:$CXL_ORDER',
    '[{\"stock_item_id\": \"$(uid 00000000c304)\", \"quantity\": $WORKERS}]', now() + interval '15 minutes', 'race'),
    '$CXL_ORDER');" >/dev/null
CXL_RES="(SELECT id FROM reservations WHERE owner = 'checkout:$CXL_ORDER')"
read -r ok bad dl oos < <(race inventory "
  SELECT CASE WHEN {i} % 2 = 0 THEN inventory_cancel('$T', $CXL_RES, '$CXL_ORDER', 'race')
              ELSE inventory_ship('$T', $CXL_RES, '$(uid 00000000c304)', 1, 'SHP-{i}', 'race') END")
check "INV-O-4 $WORKERS cancellations and shipments race on one reservation: released or shipped, never both" \
  "$(sql inventory "SELECT (status = 'released')::int + (SELECT (sum(shipped_quantity) > 0)::int FROM reservation_lines
                       WHERE reservation_id = r.id) FROM reservations r WHERE owner = 'checkout:$CXL_ORDER'")" 1
check "INV-STK-4 after the race, reserved matches the outcome exactly" \
  "$(sql inventory "SELECT CASE WHEN r.status = 'released'
                              THEN i.reserved = $WORKERS AND rel = 1 AND shipped = 0
                              ELSE i.reserved = 2 * $WORKERS - shipped AND rel = 0 AND shipped > 0 END
                       FROM reservations r, stock_items i,
                            LATERAL (SELECT count(*) AS rel FROM stock_movements m
                                      WHERE m.reservation_id = r.id AND m.kind = 'release') m,
                            LATERAL (SELECT sum(shipped_quantity) AS shipped FROM reservation_lines l
                                      WHERE l.reservation_id = r.id) l
                      WHERE r.owner = 'checkout:$CXL_ORDER' AND i.id = '$(uid 00000000c304)'")" t
check "STK deadlocks between cancellation and shipment" "$dl" 0

# ---------------------------------------------------------------------------
# pricing: single-use code held once (INV-P-4); total usage limit (INV-P-5); stored value (INV-P-7)
# ---------------------------------------------------------------------------
sql pricing "
  INSERT INTO promotions (tenant_id, id, merchant_id, name, stacking_class, total_usage_limit)
    VALUES ('$T', '$(uid 00000000c401)', '$M', 'Race single-use', 'exclusive', NULL),
           ('$T', '$(uid 00000000c402)', '$M', 'Race limit 5', 'exclusive', 5);
  INSERT INTO promotion_codes (tenant_id, id, promotion_id, merchant_id, code, single_use)
    VALUES ('$T', '$(uid 00000000c411)', '$(uid 00000000c401)', '$M', 'RACE-ONCE', true),
           ('$T', '$(uid 00000000c412)', '$(uid 00000000c402)', '$M', 'RACE-FIVE', false);
  INSERT INTO stored_value_accounts (tenant_id, id, merchant_id, kind, currency, code_hmac, code_key_ref)
    VALUES ('$T', '$(uid 00000000c421)', '$M', 'gift_card', 'BDT', sha256('race-hmac'), 'kms://test/giftcard/v1');
  INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, actor)
    VALUES ('$T', '$(uid 00000000c421)', 'issue', 5000, 'purchase', 'race', 'race');"

read -r ok bad dl oos < <(race pricing "
  INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, single_use, checkout_id)
  VALUES ('$T', '$(uid 00000000c401)', '$(uid 00000000c411)', true,
          ('00000000-0000-7000-8000-' || lpad('{i}', 12, '0'))::uuid)")
check "INV-P-4 $WORKERS checkouts race for one single-use code: exactly 1 holds it" "$ok" 1

read -r ok bad dl oos < <(race pricing "
  INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, checkout_id)
  VALUES ('$T', '$(uid 00000000c402)', '$(uid 00000000c412)',
          ('00000000-0000-7000-8000-' || lpad('{i}', 12, '0'))::uuid)")
check "INV-P-5 $WORKERS checkouts race for a 5-use promotion: exactly 5 succeed" "$ok" 5
check "INV-P-5 used_count/live redemptions after the race" \
  "$(sql pricing "SELECT used_count || '/' || (SELECT count(*) FROM promotion_redemptions r WHERE r.promotion_id = p.id AND r.status <> 'released') FROM promotions p WHERE id = '$(uid 00000000c402)'")" "5/5"

read -r ok bad dl oos < <(race pricing "
  INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, actor)
  VALUES ('$T', '$(uid 00000000c421)', 'reserve', 1000, 'checkout', 'race-{i}', 'race')")
check "INV-P-7 $WORKERS checkouts reserve 1,000 from a 5,000 gift card: exactly 5 succeed" "$ok" 5
check "INV-P-7 reserved/balance after the race" \
  "$(sql pricing "SELECT reserved_minor || '/' || balance_minor FROM stored_value_accounts WHERE id = '$(uid 00000000c421)'")" "5000/5000"

# ---------------------------------------------------------------------------
# payments: refunds in flight never exceed captured (INV-PAY-1) — 6,000 captured, refunds of 1,000 each
# ---------------------------------------------------------------------------
sql payments "
  INSERT INTO payment_intents (tenant_id, id, merchant_id, provider_account_id, idempotency_key, amount_minor, currency, capture_method)
    VALUES ('$T', '$(uid 00000000c501)', '$M', '$PSP', 'race:auth', 10000, 'BDT', 'manual');
  UPDATE payment_intents SET status = 'authorised', authorised_minor = 10000, provider_intent_id = 'pi_race'
    WHERE id = '$(uid 00000000c501)';
  UPDATE payment_intents SET status = 'partially_captured', captured_minor = 6000
    WHERE id = '$(uid 00000000c501)';"
read -r ok bad dl oos < <(race payments "
  INSERT INTO refunds (tenant_id, merchant_id, payment_intent_id, requester, source_id, provider_idempotency_key,
                       amount_minor, currency, reason_code)
  VALUES ('$T', '$M', '$(uid 00000000c501)', 'orders',
          ('00000000-0000-7000-8000-' || lpad('{i}', 12, '0'))::uuid, 'race-refund-{i}', 1000, 'BDT', 'return')")
check "INV-PAY-1 $WORKERS refunds of 1,000 race against 6,000 captured: exactly 6 succeed" "$ok" 6
check "INV-PAY-1 refunds in flight after the race (never above 6,000)" \
  "$(sql payments "SELECT sum(amount_minor) FROM refunds WHERE payment_intent_id = '$(uid 00000000c501)'")" 6000

# payments: captures in flight never exceed the authorisation (S7) — 6,000 authorised, captures of 1,000 each
sql payments "
  INSERT INTO payment_intents (tenant_id, id, merchant_id, provider_account_id, idempotency_key, amount_minor, currency, capture_method)
    VALUES ('$T', '$(uid 00000000c502)', '$M', '$PSP', 'race:capture', 6000, 'BDT', 'manual');
  UPDATE payment_intents SET status = 'authorised', authorised_minor = 6000, provider_intent_id = 'pi_race_capture'
    WHERE id = '$(uid 00000000c502)';"
read -r ok bad dl oos < <(race payments "
  INSERT INTO captures (tenant_id, merchant_id, payment_intent_id, requester, source_id, provider_idempotency_key,
                        amount_minor, currency, final)
  VALUES ('$T', '$M', '$(uid 00000000c502)', 'orders',
          ('00000000-0000-7000-8000-' || lpad('{i}', 12, '0'))::uuid, 'race-capture-{i}', 1000, 'BDT', false)")
check "INV-PAY-1 $WORKERS captures of 1,000 race against 6,000 authorised: exactly 6 are accepted" "$ok" 6

# ---------------------------------------------------------------------------
# platform: the last admin cannot be revoked (INV-T-5) — WORKERS admins, each session revokes a different one
# ---------------------------------------------------------------------------
C=00000000-0000-7000-8000-0000000000cc  # not a tenant platform_test.sql creates
sql platform "
  INSERT INTO tenants (id, slug, name) VALUES ('$C', 'tenant-race', 'Race tenant');
  INSERT INTO users (tenant_id, id, oidc_issuer, oidc_subject, email, display_name)
    SELECT '$C', ('00000000-0000-7000-8000-' || lpad(i::text, 12, '0'))::uuid, 'https://idp', 'race-' || i,
           'admin' || i || '@example.com', 'Admin ' || i
      FROM generate_series(1, $WORKERS) AS i;
  INSERT INTO role_bindings (tenant_id, principal_type, principal_id, role, granted_by)
    SELECT '$C', 'user', id, 'admin', id FROM users WHERE tenant_id = '$C';" "$C"
read -r ok bad dl oos < <(race platform "
  UPDATE role_bindings SET revoked_at = now(), revoked_by = principal_id
   WHERE tenant_id = '$C' AND principal_id = ('00000000-0000-7000-8000-' || lpad('{i}', 12, '0'))::uuid" "$C")
check "INV-T-5 $WORKERS sessions each revoke a different admin: all but one succeed" "$ok" "$((WORKERS - 1))"
check "INV-T-5 active admins after the race" \
  "$(sql platform "SELECT count(*) FROM role_bindings WHERE tenant_id = '$C' AND role = 'admin' AND revoked_at IS NULL" "$C")" 1

# ---------------------------------------------------------------------------
# ingestion: tenders sum to the order amount (INV-O-1) — sessions each add a full-amount tender to an
# order that has none yet
# ---------------------------------------------------------------------------
sql ingestion "
  INSERT INTO orders (tenant_id, id, ordered_at, merchant_id, order_source_id, external_id, revision, amount_minor,
                      currency, merchant_status, content_hash, import_id)
  VALUES ('$T', '$(uid 00000000c601)', '2026-12-05 11:00+00', '$M', '$SRC', 'COS-RACE', 1, 10000,
          'BDT', 'placed', sha256('race-order'), '$IMP');"
read -r ok bad dl oos < <(race ingestion "
  INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
                             payment_intent_ref, amount_minor, currency)
  VALUES ('$T', '$(uid 00000000c601)', '2026-12-05 11:00+00', {i}, 'provider', '$PSP',
          'pi_race_{i}', 10000, 'BDT')")
check "INV-O-1 $WORKERS sessions each add a full tender to an unpaid order: exactly 1 succeeds" "$ok" 1
check "INV-O-1 tender total after the race" \
  "$(sql ingestion "SELECT sum(amount_minor) FROM order_tenders WHERE order_id = '$(uid 00000000c601)'")" 10000

# Revisions of one first-party order arrive at once and out of order (S7 captures, §5.14.12): every session writes a
# new revision whose tender has a different captured amount. Whatever commits, captured never goes down with the
# revision number, so a stale revision cannot raise false exceptions or hide a refund.
sql ingestion "
  INSERT INTO orders (tenant_id, id, ordered_at, merchant_id, order_source_id, external_id, revision, amount_minor,
                      currency, merchant_status, content_hash, import_id)
  VALUES ('$T', '$(uid 00000000c602)', '2026-12-05 11:00+00', '$M', '$SRC', 'COS-RACE-REV', 1, 10000,
          'BDT', 'placed', sha256('race-rev'), '$IMP');
  INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
                             payment_intent_ref, amount_minor, currency)
  VALUES ('$T', '$(uid 00000000c602)', '2026-12-05 11:00+00', 1, 'provider', '$PSP', 'pi_race_rev', 10000, 'BDT');"
read -r ok bad dl oos < <(race ingestion "
  INSERT INTO orders (tenant_id, id, ordered_at, merchant_id, order_source_id, external_id, revision, amount_minor,
                      currency, merchant_status, content_hash, import_id)
  VALUES ('$T', md5('race-rev-{i}')::uuid, '2026-12-05 11:00+00', '$M', '$SRC', 'COS-RACE-REV', {i} + 1, 10000,
          'BDT', 'placed', sha256('race-rev-{i}'), '$IMP');
  INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
                             payment_intent_ref, amount_minor, captured_minor, currency)
  VALUES ('$T', md5('race-rev-{i}')::uuid, '2026-12-05 11:00+00', 1, 'provider', '$PSP', 'pi_race_rev', 10000,
          ({i} * 17 % 40) * 100, 'BDT')")
check "S7 $WORKERS revisions of one order arrive at once: no later revision has less captured than an earlier one" \
  "$(sql ingestion "SELECT count(*) FROM order_tenders a JOIN orders oa ON oa.id = a.order_id
                    JOIN order_tenders b ON b.id = a.id JOIN orders ob ON ob.id = b.order_id
                    WHERE oa.external_id = 'COS-RACE-REV' AND oa.revision < ob.revision
                      AND a.captured_minor > b.captured_minor")" 0
check "S7 every revision of the tender keeps one identity" \
  "$(sql ingestion "SELECT count(DISTINCT t.id) FROM order_tenders t JOIN orders o ON o.id = t.order_id
                    WHERE o.external_id = 'COS-RACE-REV'")" 1
check "S7 deadlocks between revisions" "$dl" 0

# ---------------------------------------------------------------------------
# checkout: at most one order per checkout (INV-CK-1) — after an ambiguous PlaceOrder, every orchestrator
# replica resumes the same checkout and records "its" order. Naive writers, no WHERE guard on status.
# ---------------------------------------------------------------------------
CK=$(uid 00000000c701)
sql checkout "
  BEGIN;
  INSERT INTO checkouts (tenant_id, id, merchant_id, cart_ref, cart_version, idempotency_key, currency, expires_at)
    VALUES ('$T', '$CK', '$M', 'cart#race', 1, 'start:race', 'BDT', now() + interval '30 minutes');
  INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key, state)
    SELECT '$T', '$CK', s, 'checkout:$CK:' || s, 'succeeded' FROM unnest(ARRAY['quote', 'reserve_stock', 'create_payment_intent']) s;
  UPDATE checkouts SET quote_id = '$(uid 00000000c711)', quote_hash = sha256('race-q'), quote_total_minor = 5000,
         quote_expires_at = now() + interval '15 minutes', payment_intent_id = '$(uid 00000000c721)', status = 'awaiting_payment'
   WHERE id = '$CK';
  UPDATE checkouts SET status = 'placing_order', payment_status_seen = 'authorised', payment_amount_seen_minor = 5000
   WHERE id = '$CK';
  INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key, state, error_code)
    VALUES ('$T', '$CK', 'place_order', 'checkout:$CK:place_order', 'started', NULL);
  UPDATE checkout_steps SET state = 'unknown', error_code = 'deadline_exceeded' WHERE checkout_id = '$CK' AND step = 'place_order';
  COMMIT;" >/dev/null
read -r ok bad dl oos < <(race checkout "
  BEGIN;
  UPDATE checkout_steps SET state = 'succeeded', remote_ref = 'ord_{i}' WHERE checkout_id = '$CK' AND step = 'place_order';
  UPDATE checkouts SET status = 'completed', order_id = ('00000000-0000-7000-8000-' || lpad('{i}', 12, '0'))::uuid, placed_at = now()
   WHERE id = '$CK';
  COMMIT;")
check "INV-CK-1 $WORKERS replicas each record an order for one checkout: exactly 1 succeeds" "$ok" 1
check "INV-CK-1 the step log and the checkout name the same single order" \
  "$(sql checkout "SELECT (SELECT remote_ref FROM checkout_steps WHERE checkout_id = '$CK' AND step = 'place_order')
                      = 'ord_' || ltrim(right(order_id::text, 12), '0') FROM checkouts WHERE id = '$CK'")" t

# checkout: the quote expires while the pivot waits for a row lock (INV-CK-2). The expiry is judged when the
# trigger runs, not when the waiting statement started.
CK2=$(uid 00000000c702)
sql checkout "
  INSERT INTO checkouts (tenant_id, id, merchant_id, cart_ref, cart_version, idempotency_key, currency, expires_at)
    VALUES ('$T', '$CK2', '$M', 'cart#lockwait', 1, 'start:lockwait', 'BDT', now() + interval '30 minutes');
  UPDATE checkouts SET quote_id = '$(uid 00000000c712)', quote_hash = sha256('lockwait-q'), quote_total_minor = 5000,
         quote_expires_at = clock_timestamp() + interval '2 seconds', payment_intent_id = '$(uid 00000000c722)'
   WHERE id = '$CK2';
  UPDATE checkouts SET status = 'awaiting_payment' WHERE id = '$CK2';" >/dev/null
docker exec -e PGOPTIONS="-c app.tenant_id=$T" "$NAME" psql -U postgres -d checkout -qtAX \
  -c "BEGIN" -c "SELECT 1 FROM checkouts WHERE id = '$CK2' FOR NO KEY UPDATE" -c "SELECT pg_sleep(3.5)" -c "COMMIT" >/dev/null &
holder=$!
sleep 0.5
if sql checkout "UPDATE checkouts SET status = 'placing_order', payment_status_seen = 'authorised',
                   payment_amount_seen_minor = 5000 WHERE id = '$CK2'" >/dev/null 2>&1; then lw=accepted; else lw=rejected; fi
wait "$holder"
check "INV-CK-2 a pivot that waited on a lock past the quote's expiry is refused" "$lw" rejected

# ---------------------------------------------------------------------------
# orders: returns and refunds compete for what was shipped and captured (INV-O-3); a cancellation races
# shipments (INV-O-4)
# ---------------------------------------------------------------------------
OR1=$(uid 00000000c801); OR2=$(uid 00000000c802)
for o in "$OR1:race-o1:CO-RACE-1:$(uid 00000000c811)" "$OR2:race-o2:CO-RACE-2:$(uid 00000000c812)"; do
  IFS=: read -r oid ck num pi <<<"$o"
  sql orders "
    BEGIN;
    INSERT INTO orders (tenant_id, id, merchant_id, checkout_id, order_number, currency, quote_id, quote_hash, tax_inclusive,
                        subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor)
      VALUES ('$T', '$oid', '$M', uuidv7(), '$num', 'BDT', '$(uid 00000000c8fe)', sha256('$ck'), true,
              40000, 0, 0, 0, 0, 40000);
    INSERT INTO order_lines (tenant_id, order_id, line_no, tax_inclusive, variant_id, sku, title, quantity, unit_price_minor,
                             subtotal_minor, discount_minor, tax_minor, total_minor)
      VALUES ('$T', '$oid', 1, true, '$(uid 00000000c8fd)', 'RACE', 'Race item', 40, 1000, 40000, 0, 0, 40000);
    INSERT INTO order_tenders (tenant_id, order_id, tender_index, kind, payment_intent_id, amount_minor, authorised_minor)
      VALUES ('$T', '$oid', 1, 'provider', '$pi', 40000, 40000);
    COMMIT;" >/dev/null
done
sql orders "
  SELECT orders_apply_payment('race-cap-1', '$OR1', 1, 'captured', 6000);
  UPDATE order_lines SET fulfilled_qty = 5 WHERE order_id = '$OR1';" >/dev/null

read -r ok bad dl oos < <(race orders "
  WITH r AS (INSERT INTO return_requests (tenant_id, order_id, method, reason, requested_by)
             VALUES ('$T', '$OR1', 'drop_off', 'race', 'customer:race') RETURNING id)
  INSERT INTO return_lines (tenant_id, return_id, order_id, line_no, quantity) SELECT '$T', id, '$OR1', 1, 1 FROM r")
check "INV-O-3 $WORKERS returns of 1 unit on a line with 5 shipped: exactly 5 succeed" "$ok" 5
check "INV-O-3 units asked back after the race" \
  "$(sql orders "SELECT sum(quantity) FROM return_lines WHERE order_id = '$OR1'")" 5

read -r ok bad dl oos < <(race orders "
  WITH r AS (INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
             VALUES ('$T', '$OR1', 'race-refund-{i}', 'support', 1000, 'race', '$(uid 00000000c8b1)') RETURNING id)
  INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
  SELECT '$T', id, '$OR1', 1, 1000 FROM r")
check "INV-O-3 $WORKERS refunds of 1,000 on a tender with 6,000 captured: exactly 6 succeed" "$ok" 6
check "INV-O-3 amount claimed by refunds after the race" \
  "$(sql orders "SELECT sum(amount_minor) FROM order_refund_allocations WHERE order_id = '$OR1'")" 6000

# Odd workers start the cancellation, even workers ship one unit. Either the cancellation wins and nothing
# ships, or a shipment wins and the order can no longer be cancelled; never both.
race orders "
  UPDATE orders SET order_status = 'cancellation_pending' WHERE id = '$OR2' AND {i} % 2 = 1;
  UPDATE order_lines SET fulfilled_qty = fulfilled_qty + 1 WHERE order_id = '$OR2' AND {i} % 2 = 0;" >/dev/null
check "INV-O-4 cancellation racing $((WORKERS / 2)) shipments: never both cancelled and shipped" \
  "$(sql orders "SELECT o.order_status || '/' || l.fulfilled_qty FROM orders o JOIN order_lines l ON l.order_id = o.id
                 WHERE o.id = '$OR2'" | sed -E 's#^cancellation_pending/0$#ok#; s#^placed/'"$((WORKERS / 2))"'$#ok#')" ok

# Odd workers place the order, even workers ask whether there is one and are told no. Exactly one side wins.
CK3=$(uid 00000000c813)
race orders "
  BEGIN;
  INSERT INTO closed_checkouts (tenant_id, checkout_id) SELECT '$T', '$CK3' WHERE {i} % 2 = 0 ON CONFLICT DO NOTHING;
  INSERT INTO orders (tenant_id, merchant_id, checkout_id, order_number, currency, quote_id, quote_hash, tax_inclusive,
                      subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor)
    SELECT '$T', '$M', '$CK3', 'CO-RACE-3', 'BDT', '$(uid 00000000c8fe)', sha256('race-o3'), true, 0, 0, 0, 0, 0, 0
     WHERE {i} % 2 = 1;
  INSERT INTO order_lines (tenant_id, order_id, line_no, tax_inclusive, variant_id, sku, title, quantity, unit_price_minor,
                           subtotal_minor, discount_minor, tax_minor, total_minor)
    SELECT '$T', id, 1, true, '$(uid 00000000c8fd)', 'RACE', 'Race item', 1, 0, 0, 0, 0, 0
      FROM orders WHERE checkout_id = '$CK3' AND {i} % 2 = 1;
  COMMIT;" >/dev/null
check "INV-CK-1 PlaceOrder racing \"is there an order?\": an order or a recorded no, never both" \
  "$(sql orders "SELECT (SELECT count(*) FROM orders WHERE checkout_id = '$CK3')
                      + (SELECT count(*) FROM closed_checkouts WHERE checkout_id = '$CK3')")" 1

# ---------------------------------------------------------------------------
# fulfilment: parallel packers cannot over-ship a line (INV-F-1)
# ---------------------------------------------------------------------------
FO=$(uid 00000000c901); CA=$(uid 00000000c902)
sql fulfilment "
  INSERT INTO carrier_accounts (tenant_id, id, merchant_id, carrier, mode, credentials_ref)
    VALUES ('$T', '$CA', '$M', 'sandbox', 'sandbox', 'vault://race/carrier');
  INSERT INTO fulfilment_orders (tenant_id, id, merchant_id, order_id, location_id, method)
    VALUES ('$T', '$FO', '$M', '$(uid 00000000c903)', '$LOC', 'ship');
  INSERT INTO fulfilment_order_lines (tenant_id, fulfilment_order_id, order_line_no, variant_id, quantity)
    VALUES ('$T', '$FO', 1, '$(uid 00000000c904)', 10);
  INSERT INTO shipments (tenant_id, fulfilment_order_id, carrier_account_id, service)
    SELECT '$T', '$FO', '$CA', 'race-' || n FROM generate_series(1, $WORKERS) n;" >/dev/null
# The parcels exist already: creating one locks the fulfilment order (0002), which would hide a missing lock
# in the quantity check itself.
read -r ok bad dl oos < <(race fulfilment "
  INSERT INTO shipment_lines (tenant_id, shipment_id, fulfilment_order_id, order_line_no, quantity)
  SELECT '$T', id, '$FO', 1, 1 FROM shipments WHERE fulfilment_order_id = '$FO' AND service = 'race-' || {i}")
check "INV-F-1 $WORKERS packers each pack 1 unit of a line of 10: exactly 10 succeed" "$ok" 10
check "INV-F-1 units packed after the race" \
  "$(sql fulfilment "SELECT sum(quantity) FROM shipment_lines WHERE fulfilment_order_id = '$FO'")" 10

# Odd workers cancel the fulfilment order, even workers start handing its labelled parcel over. Either the
# cancellation wins and nothing is handed over, or the handover wins and the order is not cancelled.
FO2=$(uid 00000000c911); SH2=$(uid 00000000c912)
for round in 1 2 3; do
  sql fulfilment "
    INSERT INTO fulfilment_orders (tenant_id, id, merchant_id, order_id, location_id, method)
      VALUES ('$T', '${FO2%?}$round', '$M', '${FO2%?}$round', '$LOC', 'ship');
    INSERT INTO shipments (tenant_id, id, fulfilment_order_id, carrier_account_id, service, label_status, tracking_number, label_object_key)
      VALUES ('$T', '${SH2%??}2$round', '${FO2%?}$round', '$CA', 'standard', 'ready', 'RACE-$round', 'labels/race');" >/dev/null
  read -r ok bad dl oos < <(race fulfilment "
    UPDATE fulfilment_orders SET stop_requested_at = now(), status = 'cancelled'
     WHERE id = '${FO2%?}$round' AND status = 'open' AND {i} % 2 = 1;
    UPDATE shipments SET handover_requested_at = now(), handover_requested_by = '$(uid 00000000c9b1)'
     WHERE id = '${SH2%??}2$round' AND handover_requested_at IS NULL AND {i} % 2 = 0;")
  check "a cancellation racing $((WORKERS / 2)) handovers of one parcel, round $round: exactly one side wins" \
    "$(sql fulfilment "SELECT (f.status = 'cancelled')::int + (s.handover_requested_at IS NOT NULL)::int
                         FROM fulfilment_orders f JOIN shipments s ON s.fulfilment_order_id = f.id WHERE f.id = '${FO2%?}$round'")" 1
done

# ---------------------------------------------------------------------------
# support: tickets merged into each other at the same moment never form a cycle (INV-SUP-2)
# ---------------------------------------------------------------------------
# Worker i merges ticket i into ticket i+1, and the last into the first: a ring. Without the lock on the
# target, every merge reads its target as still open and the ring closes.
sql support "
  INSERT INTO tickets (tenant_id, id, merchant_id, channel, requester_customer_id, pii_key_ref, subject_ciphertext)
  SELECT '$T', ('00000000-0000-7000-8000-' || lpad(to_hex(3584 + n), 12, '0'))::uuid, '$M', 'email',
         '$(uid 00000000ce01)', 'kms://race/customer', '\x00'::bytea
    FROM generate_series(1, $WORKERS) n;" >/dev/null
read -r ok bad dl oos < <(race support "
  UPDATE tickets SET status = 'merged',
         merged_into_id = ('00000000-0000-7000-8000-' || lpad(to_hex(3584 + {i} % $WORKERS + 1), 12, '0'))::uuid
   WHERE id = ('00000000-0000-7000-8000-' || lpad(to_hex(3584 + {i}), 12, '0'))::uuid")
echo "      ($ok merges succeeded, $bad refused, $dl of them deadlock victims)"
check "INV-SUP-2 $WORKERS tickets merged around a ring at once: no merge cycle" \
  "$(sql support "
    WITH RECURSIVE walk (start, cur, depth) AS (
      SELECT id, merged_into_id, 1 FROM tickets WHERE tenant_id = '$T' AND status = 'merged'
      UNION ALL
      SELECT w.start, t.merged_into_id, w.depth + 1 FROM walk w
        JOIN tickets t ON t.tenant_id = '$T' AND t.id = w.cur AND t.status = 'merged'
       WHERE w.depth <= $WORKERS)
    SELECT count(DISTINCT start) FROM walk WHERE cur = start")" 0
check "INV-SUP-2 at least one ticket in the ring stays live" \
  "$(sql support "SELECT (count(*) FILTER (WHERE status <> 'merged') > 0)::text FROM tickets WHERE tenant_id = '$T'")" true

# 40 tickets arrive at once for a team of 4: each member gets exactly 10. Without the turn's lock, tickets
# that arrive together all read the same last turn and go to the same member.
sql support "
  INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id, source_version, source_event_id)
    SELECT '$T', uuidv7(), 'user', ('00000000-0000-7000-8000-00000000ce1' || n)::uuid, 'support_agent', '$M', 1, uuidv7() FROM generate_series(1, 4) n;
  INSERT INTO team_members (tenant_id, merchant_id, team, user_id)
    SELECT '$T', '$M', 'race', ('00000000-0000-7000-8000-00000000ce1' || n)::uuid FROM generate_series(1, 4) n;
  INSERT INTO tickets (tenant_id, id, merchant_id, channel, requester_customer_id, pii_key_ref, subject_ciphertext)
  SELECT '$T', ('00000000-0000-7000-8000-' || lpad(to_hex(7680 + n), 12, '0'))::uuid, '$M', 'email',
         '$(uid 00000000ce01)', 'kms://race/customer', '\\x00'::bytea
    FROM generate_series(1, $WORKERS) n;" >/dev/null
race support "
  UPDATE tickets SET assignee_user_id = support_next_in_team('$M', 'race', 'round_robin')
   WHERE id = ('00000000-0000-7000-8000-' || lpad(to_hex(7680 + {i}), 12, '0'))::uuid" >/dev/null
check "round robin: $WORKERS tickets at once over 4 members, $((WORKERS / 4)) each" \
  "$(sql support "SELECT string_agg(n::text, ',') FROM (SELECT count(*) n FROM tickets WHERE tenant_id = '$T' AND assignee_user_id IS NOT NULL
                  GROUP BY assignee_user_id) x")" "$((WORKERS / 4)),$((WORKERS / 4)),$((WORKERS / 4)),$((WORKERS / 4))"

# ---------------------------------------------------------------------------
# dispatcher: a replayed event never sends twice (INV-N-4), and a send is claimed once
# ---------------------------------------------------------------------------
TPL=$(uid 00000000cf01); EV=$(uid 00000000cf02); MSG=$(uid 00000000cf03)
sql dispatcher "
  SELECT ensure_monthly_partitions('customer_messages', 'timestamptz', '2026-12-01', 1);
  SELECT ensure_monthly_partitions('webhook_deliveries', 'timestamptz', '2026-12-01', 1);
  BEGIN;
  INSERT INTO message_templates (tenant_id, id, key, locale, channel, category, status, active_version, created_by)
    VALUES ('$T', '$TPL', 'order.confirmation', 'en', 'email', 'transactional', 'active', 1, '$(uid 00000000cf09)');
  INSERT INTO message_template_versions (tenant_id, template_id, version, subject_template, body_template, created_by)
    VALUES ('$T', '$TPL', 1, 'Your order', 'Thanks.', '$(uid 00000000cf09)');
  COMMIT;" >/dev/null
# 40 consumer replicas receive the same OrderPlaced event at once.
read -r ok bad dl oos < <(race dispatcher "
  INSERT INTO customer_messages (tenant_id, event_occurred_at, event_id, event_type, merchant_id, customer_id, template_id)
  VALUES ('$T', '2026-12-15 10:00+00', '$EV', 'OrderPlaced', '$M', '$(uid 00000000cf04)', '$TPL')")
check "INV-N-4 $WORKERS consumers enqueue the same event and template: exactly 1 message" "$ok" 1
check "INV-N-4 messages for the event after the race" \
  "$(sql dispatcher "SELECT count(*) FROM customer_messages WHERE tenant_id = '$T' AND event_id = '$EV'")" 1
# 40 send workers pick up the same due message.
sql dispatcher "
  INSERT INTO customer_messages (tenant_id, id, event_occurred_at, event_id, event_type, merchant_id, customer_id, template_id)
  VALUES ('$T', '$MSG', '2026-12-15 10:00+00', '$(uid 00000000cf05)', 'OrderPlaced', '$M', '$(uid 00000000cf04)', '$TPL')" >/dev/null
read -r ok bad dl oos < <(race dispatcher "
  UPDATE customer_messages SET status = 'sending', recipient_hmac = sha256('race@example.test')
   WHERE tenant_id = '$T' AND id = '$MSG'")
check "$WORKERS send workers claim one message: exactly 1 claim" "$ok" 1
check "attempts counted after the race" \
  "$(sql dispatcher "SELECT attempt_count FROM customer_messages WHERE tenant_id = '$T' AND id = '$MSG'")" 1

# 40 consumer replicas queue one event for one webhook endpoint, then 40 workers claim that delivery (INV-N-1).
HOOK=$(uid 00000000cf06); HEV=$(uid 00000000cf07)
sql dispatcher "
  INSERT INTO webhook_endpoints (tenant_id, id, merchant_id, url, event_types, secret_ciphertext, secret_key_id, created_by)
  VALUES ('$T', '$HOOK', '$M', 'https://hooks.example.test/race', '{x}', '\\x01', 'k1', '$(uid 00000000cf09)')" >/dev/null
read -r ok bad dl oos < <(race dispatcher "
  INSERT INTO webhook_deliveries (tenant_id, event_occurred_at, endpoint_id, event_id, event_type, payload, merchant_id)
  VALUES ('$T', '2026-12-15 10:00+00', '$HOOK', '$HEV', 'x', '{}', '$M')")
check "INV-N-1 $WORKERS consumers queue the same event for one endpoint: exactly 1 delivery" "$ok" 1
read -r ok bad dl oos < <(race dispatcher "
  UPDATE webhook_deliveries SET status = 'delivering', next_attempt_at = now() + interval '1 minute'
   WHERE tenant_id = '$T' AND event_id = '$HEV'")
check "$WORKERS webhook workers claim one delivery: exactly 1 claim" "$ok" 1
check "webhook attempts counted after the race" \
  "$(sql dispatcher "SELECT attempt_count FROM webhook_deliveries WHERE tenant_id = '$T' AND event_id = '$HEV'")" 1

# ---------------------------------------------------------------------------
# ai: an exception has one investigation under way, and one worker does it
# ---------------------------------------------------------------------------
AI_EXC=$(uid 00000000d401)
read -r ok bad dl oos < <(race ai "
  INSERT INTO investigations (tenant_id, merchant_id, exception_id, requested_by, model, prompt_version, cost_limit_micro_usd)
  VALUES ('$T', '$M', '$AI_EXC', '$(uid 00000000d402)', 'fake', 'v', 1000)")
check "$WORKERS requests to investigate one exception at once: exactly 1 is queued" "$ok" 1
read -r ok bad dl oos < <(race ai "
  DO \$\$ BEGIN
    UPDATE investigations SET status = 'running', started_at = now(), lease_until = now() + interval '1 minute'
     WHERE tenant_id = '$T' AND exception_id = '$AI_EXC' AND status = 'queued';
    IF NOT FOUND THEN RAISE EXCEPTION 'another worker has it'; END IF;
  END \$\$")
check "$WORKERS workers claim one investigation: exactly 1 claim" "$ok" 1

if (( fails > 0 )); then
  echo "concurrency: $fails race check(s) failed"; exit 1
fi
echo "concurrency: all race checks passed ($WORKERS workers per race)"
