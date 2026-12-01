-- Module 7 (FR-23 to FR-25): the DEMO payment step, refunds and the platform commission.
-- Same conventions as 004-014. This is a MOCK: there is no real gateway. The mock lives in private.mock_gateway()
-- and the answer it gives is verified like a real provider answer would be (order reference, amount, currency, FR-24a),
-- so a real gateway can replace that ONE function later.
--
-- In simple words:
--   * Money model (DECISIONS #37): the BUYER pays HarvestX (the platform). HarvestX keeps a commission (a % of the product value,
--     5% placeholder, editable by the admin). The FARMER is paid later by the admin (Module 9 payouts, NOT here).
--   * Only an ACCEPTED order can be paid. Payment statuses: pending, paid, failed, refunded.
--   * A paid order can never be paid twice (double click, two tabs): the order row is locked, a partial unique index allows only ONE
--     pending/paid/refunded payment per order, and an optional idempotency key replays the same answer. A pending payment is reused
--     instead of creating a second one (FR-24c). A failed payment can simply be retried.
--   * Every payment stores a SNAPSHOT of commission % / commission / platform fee / farmer net, so changing the % later never
--     changes old payments.
--   * Admin: list of all payments with 4 totals, full or partial refund (reason needed, never more than was paid, race-safe, audited),
--     commission setting (audited). An order can be marked "completed" only when it is paid; cancelling a PAID order refunds it
--     in full in the same transaction.
--   * "Refunded" means: status 'refunded' only when the WHOLE amount is refunded. A partial refund keeps status 'paid' and
--     shows "refunded X" (DECISIONS #38). The refund is shared proportionally between farmer and platform (DECISIONS #37).
--   * DECISIONS #37-#39 explain the money model, the refund rule and the unpaid-order rule.

-- =====================================================================================================
-- 1. Tables (all closed: RLS on, no policies; access only through the functions below)
-- =====================================================================================================
CREATE TYPE public.payment_method AS ENUM ('bkash', 'nagad', 'card');
CREATE TYPE public.payment_status AS ENUM ('pending', 'paid', 'failed', 'refunded');

-- Settings the admin can change. ONE row only (id = 1).
CREATE TABLE public.platform_settings (
  id             SMALLINT PRIMARY KEY DEFAULT 1,
  commission_bps INTEGER NOT NULL DEFAULT 500,               -- basis points: 500 = 5.00%. Integers, never floats.
  updated_by     BIGINT REFERENCES public.users(id),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT platform_settings_one_row CHECK (id = 1),
  CONSTRAINT platform_settings_commission_range CHECK (commission_bps BETWEEN 0 AND 5000)   -- 0% to 50%
);
INSERT INTO public.platform_settings (id) VALUES (1);
ALTER TABLE public.platform_settings ENABLE ROW LEVEL SECURITY;

CREATE TABLE public.payments (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id            BIGINT NOT NULL REFERENCES public.orders(id),
  buyer_id            BIGINT NOT NULL REFERENCES public.buyer_profiles(user_id),
  method              public.payment_method NOT NULL,
  status              public.payment_status NOT NULL DEFAULT 'pending',
  -- money (integer poisha). amount = what the buyer pays = product value + platform fee (delivery / discount come with Module 8 / C9).
  product_poisha      BIGINT NOT NULL,
  platform_fee_poisha BIGINT NOT NULL DEFAULT 0,
  amount_poisha       BIGINT NOT NULL,
  -- SNAPSHOT taken when the payment is created
  commission_bps      INTEGER NOT NULL,
  commission_poisha   BIGINT NOT NULL,                       -- HarvestX keeps this out of the product value
  farmer_net_poisha   BIGINT NOT NULL,                       -- product value - commission = what the farmer is owed
  refunded_poisha     BIGINT NOT NULL DEFAULT 0,             -- total refunded so far
  reference           TEXT,                                  -- provider reference (mock)
  idempotency_key     TEXT,
  failed_reason       TEXT,                                  -- a code: DEMO_DECLINED, ORDER_CANCELLED
  paid_at             TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pay_reference_unique   UNIQUE (reference),
  CONSTRAINT pay_product_range      CHECK (product_poisha > 0 AND product_poisha <= 9000000000000000),
  CONSTRAINT pay_fee_range          CHECK (platform_fee_poisha >= 0 AND platform_fee_poisha <= 9000000000000000),
  CONSTRAINT pay_amount_sum         CHECK (amount_poisha = product_poisha + platform_fee_poisha),
  CONSTRAINT pay_commission_range   CHECK (commission_bps BETWEEN 0 AND 5000),
  CONSTRAINT pay_commission_math    CHECK (commission_poisha = round(product_poisha::numeric * commission_bps / 10000)),
  CONSTRAINT pay_net_math           CHECK (farmer_net_poisha = product_poisha - commission_poisha),
  -- total refunds can never be more than the amount paid (FR-25)
  CONSTRAINT pay_refund_range       CHECK (refunded_poisha >= 0 AND refunded_poisha <= amount_poisha),
  CONSTRAINT pay_status_matches_refund CHECK (
       (status = 'refunded' AND refunded_poisha = amount_poisha)
    OR (status = 'paid'     AND refunded_poisha < amount_poisha)
    OR (status IN ('pending', 'failed') AND refunded_poisha = 0)),
  CONSTRAINT pay_paid_at_matches    CHECK ((status IN ('paid', 'refunded')) = (paid_at IS NOT NULL)),
  CONSTRAINT pay_key_length         CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 8 AND 64)
);
-- ONE live payment per order, ever: pending, paid or refunded. Failed ones do not count, so a failed payment can be retried.
CREATE UNIQUE INDEX uq_payment_one_live_per_order ON public.payments (order_id) WHERE status IN ('pending', 'paid', 'refunded');
CREATE UNIQUE INDEX uq_payment_idempotency ON public.payments (order_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_payments_order  ON public.payments (order_id, id DESC);
CREATE INDEX idx_payments_buyer  ON public.payments (buyer_id, id DESC);
CREATE INDEX idx_payments_status ON public.payments (status, id DESC);
CREATE TRIGGER trg_payments_updated BEFORE UPDATE ON public.payments FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;

-- Every refund against a payment (FR-25: amount, reason, reference, outcome). Append-only like audit_logs.
CREATE TABLE public.refunds (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id   BIGINT NOT NULL REFERENCES public.payments(id),
  order_id     BIGINT NOT NULL REFERENCES public.orders(id),
  amount_poisha BIGINT NOT NULL,
  reason       TEXT NOT NULL,
  kind         TEXT NOT NULL,                                -- manual = admin refund, order_cancelled = refunded by cancelling a paid order
  reference    TEXT NOT NULL,                                -- provider reference (mock)
  outcome      TEXT NOT NULL DEFAULT 'succeeded',            -- the mock always succeeds; a real gateway may add 'failed'
  actor_id     BIGINT NOT NULL REFERENCES public.users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT refund_amount_range CHECK (amount_poisha > 0 AND amount_poisha <= 9000000000000000),
  CONSTRAINT refund_reason_length CHECK (length(reason) BETWEEN 3 AND 500),
  CONSTRAINT refund_kind CHECK (kind IN ('manual', 'order_cancelled')),
  CONSTRAINT refund_outcome CHECK (outcome IN ('succeeded')),
  CONSTRAINT refund_reference_unique UNIQUE (reference)
);
CREATE INDEX idx_refunds_payment ON public.refunds (payment_id, id);
CREATE TRIGGER trg_refunds_append_only BEFORE UPDATE OR DELETE ON public.refunds FOR EACH ROW EXECUTE FUNCTION public.forbid_change();
ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY;

-- =====================================================================================================
-- 2. Helpers (schema private: the API roles cannot call them)
-- =====================================================================================================
CREATE FUNCTION private.pay_no(pid bigint) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT 'PAY-' || lpad(pid::text, 6, '0')
$$;

-- What part of the money that is STILL with HarvestX (amount - refunded) belongs to the farmer. A refund is shared
-- proportionally between farmer and platform. The platform part is always (amount - refunded) - farmer part, so the two parts
-- add up exactly (no poisha is lost to rounding).
CREATE FUNCTION private.farmer_share(farmer_net bigint, amount bigint, refunded bigint) RETURNS bigint LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT round(farmer_net::numeric * (amount - refunded) / amount)::bigint
$$;

-- THE MOCK GATEWAY. A real provider would be called here. It answers like a provider would: its own reference, the order
-- reference and amount it saw, the currency, and the outcome.
CREATE FUNCTION private.mock_gateway(order_ref text, amount bigint, method text, fail boolean) RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'reference', 'MOCK-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)),
    'orderRef', order_ref, 'amount', amount, 'currency', 'BDT', 'method', method,
    'outcome', CASE WHEN fail THEN 'declined' ELSE 'success' END)
$$;

-- FR-24a: only trust a provider answer whose order reference, amount and currency match what we asked for.
CREATE FUNCTION private.gateway_matches(g jsonb, order_ref text, amount bigint) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT coalesce(g ->> 'orderRef' = order_ref AND (g ->> 'amount')::bigint = amount AND g ->> 'currency' = 'BDT', false)
$$;

-- The payment that counts for an order: the live one (pending / paid / refunded) if there is one, else the latest failed one.
-- If the order has no payment at all, the result is a row with every field NULL (check "id IS NULL").
CREATE FUNCTION private.latest_payment(oid bigint) RETURNS public.payments LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT * FROM public.payments WHERE order_id = oid ORDER BY (status = 'failed'), id DESC LIMIT 1
$$;

-- Give money back. Callers MUST have locked the payment row (FOR UPDATE) and re-read it after the lock, so two refunds at the
-- same moment cannot both pass the "not more than was paid" check. One call = refund row + payment update + audit row.
CREATE FUNCTION private.do_refund(pay public.payments, amount bigint, why text, kind text, actor public.users) RETURNS public.payments
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE done public.payments; is_full boolean;
BEGIN
  IF pay.status <> 'paid' THEN PERFORM private.fail('INVALID_PAYMENT_STATE', 409, NULL); END IF;
  IF amount < 1 OR amount > pay.amount_poisha - pay.refunded_poisha THEN PERFORM private.fail('REFUND_EXCEEDS_PAID', 409, NULL); END IF;
  is_full := amount = pay.amount_poisha - pay.refunded_poisha;
  INSERT INTO public.refunds (payment_id, order_id, amount_poisha, reason, kind, reference, actor_id)
    VALUES (pay.id, pay.order_id, amount, why, kind, 'RFND-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)), actor.id);
  UPDATE public.payments
     SET refunded_poisha = refunded_poisha + amount,
         status = CASE WHEN is_full THEN 'refunded'::public.payment_status ELSE status END
   WHERE id = pay.id RETURNING * INTO done;
  PERFORM private.audit(actor.id, 'payment.refunded', 'payment', pay.id::text, why,
    jsonb_build_object('orderNo', private.order_no(pay.order_id), 'paymentNo', private.pay_no(pay.id), 'amountPoisha', amount,
                       'totalRefundedPoisha', done.refunded_poisha, 'full', is_full, 'kind', kind));
  RETURN done;
END $$;

-- One payment as the viewer may see it.
--   buyer or admin : amounts, method, reference, refunds (the refund REASON is for admins only)
--   admin only     : commission and farmer amounts
--   everybody else (the farmer of the order): only status and time. The farmer's own money is in order_detail -> farmerMoney.
CREATE FUNCTION private.payment_view(pay public.payments, viewer public.users) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v jsonb; refs jsonb; adm boolean := viewer.role = 'admin';
BEGIN
  IF pay.id IS NULL THEN RETURN NULL; END IF;
  v := jsonb_build_object('id', pay.id, 'paymentNo', private.pay_no(pay.id), 'status', pay.status,
                          'createdAt', pay.created_at, 'paidAt', pay.paid_at, 'productPoisha', pay.product_poisha);
  IF adm OR viewer.id = pay.buyer_id THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', r.id, 'amountPoisha', r.amount_poisha, 'kind', r.kind, 'reference', r.reference, 'createdAt', r.created_at,
        'reason', CASE WHEN adm THEN r.reason END,
        'actorName', CASE WHEN adm THEN (SELECT x.full_name FROM public.users x WHERE x.id = r.actor_id) END) ORDER BY r.id), '[]') INTO refs
    FROM public.refunds r WHERE r.payment_id = pay.id;
    v := v || jsonb_build_object('method', pay.method, 'platformFeePoisha', pay.platform_fee_poisha, 'amountPoisha', pay.amount_poisha,
                                 'refundedPoisha', pay.refunded_poisha, 'reference', pay.reference, 'failedReason', pay.failed_reason, 'refunds', refs);
  END IF;
  IF adm THEN
    v := v || jsonb_build_object('commissionBps', pay.commission_bps, 'commissionPoisha', pay.commission_poisha,
                                 'farmerNetPoisha', pay.farmer_net_poisha,
                                 'farmerOwedPoisha', private.farmer_share(pay.farmer_net_poisha, pay.amount_poisha, pay.refunded_poisha));
  END IF;
  RETURN v;
END $$;

-- One payment as an admin list row.
CREATE FUNCTION private.payment_card(pay public.payments) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE o public.orders;
BEGIN
  SELECT * INTO o FROM public.orders WHERE id = pay.order_id;
  RETURN jsonb_build_object(
    'id', pay.id, 'paymentNo', private.pay_no(pay.id), 'orderId', pay.order_id, 'orderNo', private.order_no(pay.order_id),
    'orderStatus', o.status,
    'buyerName', (SELECT bp.business_name FROM public.buyer_profiles bp WHERE bp.user_id = pay.buyer_id),
    'farmerName', (SELECT fp.full_name FROM public.farmer_profiles fp WHERE fp.user_id = o.farmer_id),
    'method', pay.method, 'status', pay.status, 'amountPoisha', pay.amount_poisha, 'refundedPoisha', pay.refunded_poisha,
    'platformFeePoisha', pay.platform_fee_poisha, 'commissionPoisha', pay.commission_poisha,
    'farmerOwedPoisha', private.farmer_share(pay.farmer_net_poisha, pay.amount_poisha, pay.refunded_poisha),
    'createdAt', pay.created_at, 'paidAt', pay.paid_at);
END $$;

-- =====================================================================================================
-- 3. Orders learn about payments (replaces the 014 helpers; same names, same old fields, new fields added)
-- =====================================================================================================
-- List card: + paymentStatus (NULL = not paid yet / no payment) and refundedPoisha.
CREATE OR REPLACE FUNCTION private.order_card(o public.orders, viewer public.users) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE names jsonb; n int; pay public.payments;
BEGIN
  SELECT count(*), coalesce(jsonb_agg(jsonb_build_object('en', crop_name_en, 'bn', crop_name_bn) ORDER BY id) FILTER (WHERE rn <= 3), '[]') INTO n, names
  FROM (SELECT oi.*, row_number() OVER (ORDER BY oi.id) AS rn FROM public.order_items oi WHERE oi.order_id = o.id) q;
  pay := private.latest_payment(o.id);
  RETURN jsonb_build_object(
    'id', o.id, 'orderNo', private.order_no(o.id), 'status', o.status, 'subtotalPoisha', o.subtotal_poisha,
    'createdAt', o.created_at, 'updatedAt', o.updated_at,
    'buyerName', (SELECT bp.business_name FROM public.buyer_profiles bp WHERE bp.user_id = o.buyer_id),
    'farmerName', (SELECT fp.full_name FROM public.farmer_profiles fp WHERE fp.user_id = o.farmer_id),
    'itemCount', n, 'crops', names,
    'paymentStatus', pay.status, 'refundedPoisha', coalesce(pay.refunded_poisha, 0),
    -- for the buyer: the status changed since they last opened it. for the farmer: waiting for their answer.
    'unseen', CASE WHEN viewer.id = o.buyer_id THEN o.status <> o.buyer_seen_status ELSE false END,
    'needsAction', viewer.id = o.farmer_id AND o.status = 'placed');
END $$;

-- Full order: + payment, + canPay, + farmerMoney (farmer only: "you will receive X after commission").
-- canAdminComplete now also needs a PAID payment.
CREATE OR REPLACE FUNCTION private.order_detail(o public.orders, viewer public.users, names boolean) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE items jsonb; events jsonb; d public.districts; up public.upazilas; pay public.payments; fm jsonb := NULL; bps int; comm bigint;
BEGIN
  SELECT * INTO d FROM public.districts WHERE id = o.delivery_district_id;
  SELECT * INTO up FROM public.upazilas WHERE id = o.delivery_upazila_id;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', oi.id, 'listingId', oi.listing_id, 'cropNameEn', oi.crop_name_en, 'cropNameBn', oi.crop_name_bn, 'variety', oi.variety,
      'unit', oi.unit, 'unitWeightKg', oi.unit_weight_kg, 'quantity', oi.quantity,
      'unitPricePoisha', oi.unit_price_poisha, 'lineTotalPoisha', oi.line_total_poisha,
      'pickupDistrictNameEn', (SELECT name_en FROM public.districts WHERE id = oi.pickup_district_id),
      'pickupDistrictNameBn', (SELECT name_bn FROM public.districts WHERE id = oi.pickup_district_id)) ORDER BY oi.id), '[]') INTO items
  FROM public.order_items oi WHERE oi.order_id = o.id;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id, 'fromStatus', e.from_status, 'toStatus', e.to_status, 'reason', e.reason, 'createdAt', e.created_at,
      'actorRole', e.actor_role,
      'actorName', CASE WHEN names THEN (SELECT x.full_name FROM public.users x WHERE x.id = e.actor_id) ELSE NULL END) ORDER BY e.id), '[]') INTO events
  FROM public.order_events e WHERE e.order_id = o.id;
  pay := private.latest_payment(o.id);

  -- the farmer's own money: from the payment snapshot if there is a live payment, else an estimate with today's commission
  IF viewer.id = o.farmer_id AND o.status IN ('accepted', 'completed') THEN
    IF pay.id IS NOT NULL AND pay.status <> 'failed' THEN
      fm := jsonb_build_object('commissionBps', pay.commission_bps, 'commissionPoisha', pay.commission_poisha,
              'netPoisha', private.farmer_share(pay.farmer_net_poisha, pay.amount_poisha, pay.refunded_poisha),
              'paid', pay.status IN ('paid', 'refunded'));
    ELSE
      SELECT commission_bps INTO bps FROM public.platform_settings WHERE id = 1;
      comm := round(o.subtotal_poisha::numeric * bps / 10000)::bigint;
      fm := jsonb_build_object('commissionBps', bps, 'commissionPoisha', comm, 'netPoisha', o.subtotal_poisha - comm, 'paid', false);
    END IF;
  END IF;

  RETURN private.order_card(o, viewer) || jsonb_build_object(
    'statusReason', o.status_reason, 'buyerNote', o.buyer_note,
    'deliveryLabel', o.delivery_label, 'deliveryLine', o.delivery_line,
    'deliveryDistrictNameEn', d.name_en, 'deliveryDistrictNameBn', d.name_bn,
    'deliveryUpazilaNameEn', up.name_en, 'deliveryUpazilaNameBn', up.name_bn,
    'items', items, 'events', events,
    'payment', private.payment_view(pay, viewer), 'farmerMoney', fm,
    'canPay',     viewer.id = o.buyer_id  AND o.status = 'accepted' AND (pay.id IS NULL OR pay.status IN ('failed', 'pending')),
    'canCancel',  viewer.id = o.buyer_id  AND o.status = 'placed',
    'canAccept',  viewer.id = o.farmer_id AND o.status = 'placed',
    'canReject',  viewer.id = o.farmer_id AND o.status = 'placed',
    'canAdminCancel',   viewer.role = 'admin' AND o.status IN ('placed', 'accepted'),
    'canAdminComplete', viewer.role = 'admin' AND o.status = 'accepted' AND coalesce(pay.status = 'paid', false));   -- no payment = NULL = false
END $$;

-- =====================================================================================================
-- 4. API: buyer pays (approved buyers only) and opens the receipt
-- =====================================================================================================
-- Pay an ACCEPTED order with the mock gateway. Input: orderId, method (bkash | nagad | card), optional idempotencyKey,
-- optional simulateFailure (the demo way to test a failed payment). Card / phone numbers are never sent here.
-- A suspended buyer may still pay an order that is already accepted (that finishes old work, it does not start new activity).
-- A failed payment is a normal answer (status 'failed'), NOT an error, so the failed row stays in the database.
CREATE FUNCTION public.pay_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; m text; sim boolean; ikey text; pay public.payments; bps int; comm bigint; g jsonb; oref text;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  oid  := private.j_int(p, 'orderId', 1, 9007199254740991);
  m    := private.j_enum(p, 'method', ARRAY['bkash', 'nagad', 'card']);
  sim  := coalesce(private.j_bool(p, 'simulateFailure'), false);
  ikey := private.j_text(p, 'idempotencyKey', 8, 64, false);

  -- the order row lock: two clicks / two tabs for the same order take turns here
  SELECT * INTO o FROM public.orders WHERE id = oid AND buyer_id = u.id FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;

  -- same idempotency key again (a double click): give the same answer, do nothing new
  IF ikey IS NOT NULL THEN
    SELECT * INTO pay FROM public.payments WHERE order_id = o.id AND idempotency_key = ikey;
    IF pay.id IS NOT NULL THEN
      RETURN jsonb_build_object('payment', private.payment_view(pay, u), 'order', private.order_detail(o, u, false), 'replayed', true);
    END IF;
  END IF;

  -- a paid (or refunded) order is never paid again. A pending payment is reused (FR-24c), never doubled.
  SELECT * INTO pay FROM public.payments WHERE order_id = o.id AND status IN ('pending', 'paid', 'refunded') FOR UPDATE;
  IF pay.status = 'paid'     THEN PERFORM private.fail('ORDER_ALREADY_PAID', 409, NULL); END IF;
  IF pay.status = 'refunded' THEN PERFORM private.fail('PAYMENT_REFUNDED', 409, NULL); END IF;
  IF o.status <> 'accepted'  THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;

  IF pay.id IS NULL THEN
    -- new payment: take the snapshot of the commission now
    SELECT commission_bps INTO bps FROM public.platform_settings WHERE id = 1;
    comm := round(o.subtotal_poisha::numeric * bps / 10000)::bigint;
    INSERT INTO public.payments (order_id, buyer_id, method, product_poisha, platform_fee_poisha, amount_poisha,
                                 commission_bps, commission_poisha, farmer_net_poisha, idempotency_key)
      VALUES (o.id, u.id, m::public.payment_method, o.subtotal_poisha, 0, o.subtotal_poisha, bps, comm, o.subtotal_poisha - comm, ikey)
      RETURNING * INTO pay;
  ELSE
    UPDATE public.payments SET method = m::public.payment_method, idempotency_key = coalesce(ikey, idempotency_key)
     WHERE id = pay.id RETURNING * INTO pay;
  END IF;

  -- the mock gateway answers; we only trust an answer that matches the order and the amount (FR-24a)
  oref := private.order_no(o.id);
  g := private.mock_gateway(oref, pay.amount_poisha, m, sim);
  IF NOT private.gateway_matches(g, oref, pay.amount_poisha) THEN PERFORM private.fail('PAYMENT_VERIFICATION_FAILED', 502, NULL); END IF;

  IF g ->> 'outcome' = 'success' THEN
    UPDATE public.payments SET status = 'paid', paid_at = now(), reference = g ->> 'reference' WHERE id = pay.id RETURNING * INTO pay;
    PERFORM private.audit(u.id, 'payment.paid', 'payment', pay.id::text, NULL,
      jsonb_build_object('orderNo', oref, 'paymentNo', private.pay_no(pay.id), 'amountPoisha', pay.amount_poisha, 'method', m));
  ELSE
    UPDATE public.payments SET status = 'failed', failed_reason = 'DEMO_DECLINED', reference = g ->> 'reference' WHERE id = pay.id RETURNING * INTO pay;
  END IF;
  RETURN jsonb_build_object('payment', private.payment_view(pay, u), 'order', private.order_detail(o, u, false), 'replayed', false);
END $$;

-- The receipt of a paid order (also shown after a refund, with the refund lines). Only the buyer of the order.
CREATE FUNCTION public.get_receipt(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; pay public.payments;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  SELECT * INTO o FROM public.orders WHERE id = oid AND buyer_id = u.id;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  SELECT * INTO pay FROM public.payments WHERE order_id = o.id AND status IN ('paid', 'refunded');
  IF pay.id IS NULL THEN PERFORM private.fail('PAYMENT_NOT_FOUND', 404, NULL); END IF;
  RETURN jsonb_build_object('receipt', jsonb_build_object(
    'receiptNo', 'RC-' || lpad(pay.id::text, 6, '0'),
    'order', private.order_detail(o, u, false),
    'payment', private.payment_view(pay, u)));
END $$;

-- =====================================================================================================
-- 5. API: admin (payments, refunds, commission). Admin only; every money / settings change is audited.
-- =====================================================================================================
-- Filters: status, q (payment number PAY-000012, order number HX-000123, a bare number = either, the provider reference,
-- or part of the buyer / farmer name), beforeId (next page).
-- Also returns the 4 totals over ALL payments (not only this page) and how many payments each status has.
--   collected      = all money that was paid in (paid + refunded payments)
--   refunded       = all money given back
--   owedToFarmers  = the farmers' share of what HarvestX still holds (payouts come with Module 9)
--   platformIncome = the rest = HarvestX's own income (commission + platform fee), after refunds
CREATE FUNCTION public.admin_list_payments(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; st text; q text; pat text; qpid bigint; qoid bigint; before_id bigint; lim int; rows jsonb; counts jsonb; totals jsonb; more boolean; ids bigint[];
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  st := private.j_enum(p, 'status', ARRAY['pending', 'paid', 'failed', 'refunded'], false);
  q := private.j_text(p, 'q', 1, 80, false);
  before_id := private.j_int(p, 'beforeId', 1, 9007199254740991, false);
  lim := coalesce(private.j_int(p, 'limit', 1, 100, false), 50);
  IF q IS NOT NULL THEN
    pat := private.like_pattern(q);
    IF    q ~* '^pay-?[0-9]{1,15}$' THEN qpid := regexp_replace(q, '[^0-9]', '', 'g')::bigint;
    ELSIF q ~* '^hx-?[0-9]{1,15}$'  THEN qoid := regexp_replace(q, '[^0-9]', '', 'g')::bigint;
    ELSIF q ~  '^[0-9]{1,15}$'      THEN qpid := q::bigint; qoid := q::bigint;
    END IF;
  END IF;

  SELECT array_agg(t.id ORDER BY t.id DESC) INTO ids FROM (
    SELECT p2.id FROM public.payments p2
    JOIN public.orders o2 ON o2.id = p2.order_id
    LEFT JOIN public.buyer_profiles bp ON bp.user_id = p2.buyer_id
    LEFT JOIN public.users bu ON bu.id = p2.buyer_id
    LEFT JOIN public.farmer_profiles fp ON fp.user_id = o2.farmer_id
    WHERE (st IS NULL OR p2.status = st::public.payment_status)
      AND (before_id IS NULL OR p2.id < before_id)
      AND (q IS NULL OR p2.id = qpid OR o2.id = qoid OR p2.reference ILIKE pat OR bp.business_name ILIKE pat OR bu.full_name ILIKE pat OR fp.full_name ILIKE pat)
    ORDER BY p2.id DESC LIMIT lim + 1) t;
  more := coalesce(array_length(ids, 1), 0) > lim;
  IF more THEN ids := ids[1:lim]; END IF;
  SELECT coalesce(jsonb_agg(private.payment_card(x) ORDER BY x.id DESC), '[]') INTO rows FROM public.payments x WHERE x.id = ANY (coalesce(ids, '{}'));
  SELECT coalesce(jsonb_object_agg(status, n), '{}') INTO counts FROM (SELECT status, count(*) AS n FROM public.payments GROUP BY status) c;
  SELECT jsonb_build_object(
      'collectedPoisha',      coalesce(sum(amount_poisha), 0),
      'refundedPoisha',       coalesce(sum(refunded_poisha), 0),
      'owedToFarmersPoisha',  coalesce(sum(f), 0),
      'platformIncomePoisha', coalesce(sum(amount_poisha - refunded_poisha - f), 0)) INTO totals
  FROM (SELECT amount_poisha, refunded_poisha, private.farmer_share(farmer_net_poisha, amount_poisha, refunded_poisha) AS f
          FROM public.payments WHERE status IN ('paid', 'refunded')) s;
  RETURN jsonb_build_object('payments', rows, 'hasMore', more, 'counts', counts, 'totals', totals);
END $$;

CREATE FUNCTION public.admin_get_payment(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; pay public.payments; pid bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  pid := private.j_int(p, 'paymentId', 1, 9007199254740991);
  SELECT * INTO pay FROM public.payments WHERE id = pid;
  IF pay.id IS NULL THEN PERFORM private.fail('PAYMENT_NOT_FOUND', 404, NULL); END IF;
  RETURN jsonb_build_object('payment', private.payment_card(pay) || private.payment_view(pay, u));
END $$;

-- Refund a PAID payment, in full (leave amountPoisha out) or in part. A reason is required. The payment row is locked and
-- re-read, so two admins refunding at the same moment can never give back more than was paid.
CREATE FUNCTION public.admin_refund(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; pay public.payments; pid bigint; why text; amt bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  pid := private.j_int(p, 'paymentId', 1, 9007199254740991);
  why := private.j_text(p, 'reason', 3, 500, true);
  amt := private.j_int(p, 'amountPoisha', 1, 9000000000000000, false);
  SELECT * INTO pay FROM public.payments WHERE id = pid FOR UPDATE;
  IF pay.id IS NULL THEN PERFORM private.fail('PAYMENT_NOT_FOUND', 404, NULL); END IF;
  IF pay.status <> 'paid' THEN PERFORM private.fail('INVALID_PAYMENT_STATE', 409, NULL); END IF;
  IF amt IS NULL THEN amt := pay.amount_poisha - pay.refunded_poisha; END IF;      -- no amount = refund everything that is left
  pay := private.do_refund(pay, amt, why, 'manual', u);
  RETURN jsonb_build_object('payment', private.payment_card(pay) || private.payment_view(pay, u));
END $$;

CREATE FUNCTION public.admin_get_settings() RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; s public.platform_settings;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  SELECT * INTO s FROM public.platform_settings WHERE id = 1;
  RETURN jsonb_build_object('settings', jsonb_build_object('commissionBps', s.commission_bps, 'updatedAt', s.updated_at,
    'updatedByName', (SELECT x.full_name FROM public.users x WHERE x.id = s.updated_by)));
END $$;

-- Change the commission. Input: commissionPercent like "5" or "7.5" (0 to 50, at most 2 decimals). Only NEW payments use it;
-- old payments keep their snapshot.
CREATE FUNCTION public.admin_set_commission(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; s public.platform_settings; pct numeric; bps int; old_bps int;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  pct := private.j_dec(p, 'commissionPercent', '^[0-9]{1,2}(\.[0-9]{1,2})?$', 'INVALID_COMMISSION', true);
  bps := round(pct * 100)::int;
  IF bps < 0 OR bps > 5000 THEN PERFORM private.invalid('commissionPercent', 'INVALID_COMMISSION'); END IF;
  SELECT * INTO s FROM public.platform_settings WHERE id = 1 FOR UPDATE;
  old_bps := s.commission_bps;
  IF old_bps <> bps THEN
    UPDATE public.platform_settings SET commission_bps = bps, updated_by = u.id, updated_at = now() WHERE id = 1 RETURNING * INTO s;
    PERFORM private.audit(u.id, 'settings.commission_changed', 'platform_settings', '1', NULL,
      jsonb_build_object('fromBps', old_bps, 'toBps', bps));
  END IF;
  RETURN jsonb_build_object('settings', jsonb_build_object('commissionBps', s.commission_bps, 'updatedAt', s.updated_at,
    'updatedByName', (SELECT x.full_name FROM public.users x WHERE x.id = s.updated_by)));
END $$;

-- =====================================================================================================
-- 6. Admin cancel / complete now know about payments (replace the 014 functions; their grants stay)
-- =====================================================================================================
-- Cancelling a PAID order refunds the buyer in FULL in the same transaction (order row first, then payment row: same lock
-- order everywhere). A payment that was only pending is closed as failed.
CREATE OR REPLACE FUNCTION public.admin_cancel_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; why text; prev public.order_status; pay public.payments; back bigint := 0;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  why := private.j_text(p, 'reason', 3, 500, true);
  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status NOT IN ('placed', 'accepted') THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  prev := o.status;
  UPDATE public.orders SET status = 'cancelled', status_reason = why WHERE id = o.id RETURNING * INTO o;
  PERFORM private.release_stock(o.id);
  PERFORM private.order_event(o.id, u, prev, 'cancelled', why);

  SELECT * INTO pay FROM public.payments WHERE order_id = o.id AND status IN ('pending', 'paid') FOR UPDATE;
  IF pay.status = 'pending' THEN
    UPDATE public.payments SET status = 'failed', failed_reason = 'ORDER_CANCELLED' WHERE id = pay.id;
  ELSIF pay.status = 'paid' THEN
    back := pay.amount_poisha - pay.refunded_poisha;                              -- everything that was not refunded yet
    pay := private.do_refund(pay, back, why, 'order_cancelled', u);
  END IF;

  PERFORM private.audit(u.id, 'order.admin_cancelled', 'order', o.id::text, why,
    jsonb_build_object('from', prev, 'orderNo', private.order_no(o.id), 'refundedPoisha', back));
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- Demo shortcut (there is no delivery module yet): an admin marks an ACCEPTED and PAID order as completed.
-- The payment row is locked in share mode, so a refund cannot sneak in between the check and the status change.
CREATE OR REPLACE FUNCTION public.admin_complete_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; pay public.payments;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'accepted' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  SELECT * INTO pay FROM public.payments WHERE order_id = o.id AND status = 'paid' FOR SHARE;
  IF pay.id IS NULL THEN PERFORM private.fail('PAYMENT_REQUIRED', 409, NULL); END IF;
  UPDATE public.orders SET status = 'completed' WHERE id = o.id RETURNING * INTO o;
  PERFORM private.order_event(o.id, u, 'accepted', 'completed', NULL);
  PERFORM private.audit(u.id, 'order.admin_completed', 'order', o.id::text, NULL, jsonb_build_object('orderNo', private.order_no(o.id)));
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- =====================================================================================================
-- 7. Who may call what (logged-in only; the role is checked inside each function)
-- =====================================================================================================
SELECT private.grant_api('public.pay_order(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.get_receipt(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_list_payments(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_get_payment(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_refund(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_get_settings()'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_set_commission(jsonb)'::regprocedure, 'authenticated');
