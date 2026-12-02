-- Module 8 + 9 (FR-26 to FR-32): delivery with HarvestX's OWN transport, delivery income, farmer settlement and payout.
-- Same conventions as 004-015. Payment and payout are MOCK / MANUAL: staff pay the farmer outside the system and RECORD it here.
--
-- In simple words:
--   * Flow: placed -> farmer accepts -> staff confirm the delivery charge + dates -> buyer pays (product + delivery charge)
--     -> farmer marks "ready" -> staff assign our vehicle -> pickup record (real quantity, grade) -> on the way -> delivered
--     -> buyer accepts or reports a problem within the inspection time (else it is accepted by itself) -> the farmer's payout
--     becomes payable -> the admin records the payout.
--   * Delivery and payout have their OWN tables and statuses (FR-21); orders.status = 'completed' now means "buyer accepted".
--   * The delivery charge is 100% HarvestX income. The commission is only on the PRODUCT value (clarification C3).
--   * A refund has two parts, product money and delivery money, so refunding the delivery charge never reduces the farmer.
--   * Money rule used everywhere:  farmer owed = (product - product refunds) - round(that x commission%) - flat deduction.
--   * Lock order everywhere: order row -> payment row -> payout row.

-- =====================================================================================================
-- 1. Types, settings, existing tables
-- =====================================================================================================
CREATE TYPE public.shipment_status AS ENUM ('scheduled', 'picked_up', 'in_transit', 'delivery_attempted', 'delivered', 'delivery_exception');
CREATE TYPE public.payout_status   AS ENUM ('pending', 'processing', 'paid', 'failed', 'reversed');
CREATE TYPE public.payout_method   AS ENUM ('bkash', 'nagad', 'bank');

-- settings: default delivery rate (placeholder BDT 3 per kg), inspection time (C4: 24 h), flat transport deduction from the farmer (FR-31, default 0)
ALTER TABLE public.platform_settings
  ADD COLUMN default_rate_poisha_per_kg BIGINT  NOT NULL DEFAULT 300,
  ADD COLUMN inspection_hours           INTEGER NOT NULL DEFAULT 24,
  ADD COLUMN transport_deduction_poisha BIGINT  NOT NULL DEFAULT 0,
  ADD CONSTRAINT ps_rate_range    CHECK (default_rate_poisha_per_kg BETWEEN 0 AND 10000000),
  ADD CONSTRAINT ps_inspection    CHECK (inspection_hours BETWEEN 1 AND 720),
  ADD CONSTRAINT ps_deduction     CHECK (transport_deduction_poisha BETWEEN 0 AND 100000000);

-- the delivery charge is saved on the order (NULL = staff have not confirmed it yet, so the buyer cannot pay)
ALTER TABLE public.orders
  ADD COLUMN delivery_charge_poisha BIGINT,
  ADD COLUMN delivery_charge_set_by BIGINT REFERENCES public.users(id),
  ADD COLUMN delivery_charge_set_at TIMESTAMPTZ,
  ADD COLUMN buyer_accepted_at      TIMESTAMPTZ,       -- "accepted" is separate from "received" (shipments.delivered_at), FR-30
  ADD COLUMN accepted_via           TEXT,              -- buyer | auto (inspection time ended) | resolution (admin closed a complaint)
  ADD CONSTRAINT order_charge_range CHECK (delivery_charge_poisha IS NULL OR delivery_charge_poisha BETWEEN 0 AND 9000000000000000),
  ADD CONSTRAINT order_accept_via   CHECK (accepted_via IS NULL OR accepted_via IN ('buyer', 'auto', 'resolution')),
  ADD CONSTRAINT order_accept_pair  CHECK ((buyer_accepted_at IS NULL) = (accepted_via IS NULL));

-- payments: amount = product + platform fee + delivery charge. Refunds are split into product money and delivery money.
ALTER TABLE public.payments
  ADD COLUMN delivery_charge_poisha   BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN refunded_product_poisha  BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN refunded_delivery_poisha BIGINT NOT NULL DEFAULT 0;      -- delivery charge + platform fee
UPDATE public.payments SET refunded_product_poisha = refunded_poisha;   -- before 016 there was no delivery charge: every refund was product money
ALTER TABLE public.payments
  DROP CONSTRAINT pay_amount_sum,
  ADD CONSTRAINT pay_amount_sum     CHECK (amount_poisha = product_poisha + platform_fee_poisha + delivery_charge_poisha),
  ADD CONSTRAINT pay_delivery_range CHECK (delivery_charge_poisha BETWEEN 0 AND 9000000000000000),
  ADD CONSTRAINT pay_refund_parts   CHECK (refunded_poisha = refunded_product_poisha + refunded_delivery_poisha
                                           AND refunded_product_poisha <= product_poisha
                                           AND refunded_delivery_poisha <= delivery_charge_poisha + platform_fee_poisha);

ALTER TABLE public.refunds
  ADD COLUMN product_part_poisha  BIGINT NOT NULL DEFAULT 0,       -- older rows (before 016) keep 0 / 0
  ADD COLUMN delivery_part_poisha BIGINT NOT NULL DEFAULT 0,
  DROP CONSTRAINT refund_kind,
  ADD CONSTRAINT refund_kind  CHECK (kind IN ('manual', 'order_cancelled', 'adjustment', 'complaint')),
  ADD CONSTRAINT refund_parts CHECK ((product_part_poisha = 0 AND delivery_part_poisha = 0) OR product_part_poisha + delivery_part_poisha = amount_poisha);

-- =====================================================================================================
-- 2. New tables (all closed: RLS on, no policies)
-- =====================================================================================================
-- Route rates (C10): pickup district -> delivery district. No row = the default rate. supported = false blocks the route (FR-26).
CREATE TABLE public.delivery_routes (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pickup_district_id   SMALLINT NOT NULL REFERENCES public.districts(id),
  delivery_district_id SMALLINT NOT NULL REFERENCES public.districts(id),
  rate_poisha_per_kg   BIGINT,
  supported            BOOLEAN NOT NULL DEFAULT true,
  updated_by           BIGINT REFERENCES public.users(id),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT route_unique UNIQUE (pickup_district_id, delivery_district_id),
  CONSTRAINT route_rate_range CHECK (rate_poisha_per_kg IS NULL OR rate_poisha_per_kg BETWEEN 0 AND 10000000)
);
ALTER TABLE public.delivery_routes ENABLE ROW LEVEL SECURITY;

-- Our own vehicles / drivers (no login for drivers).
CREATE TABLE public.vehicles (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name         TEXT NOT NULL,                       -- driver or vehicle label shown to staff
  vehicle_type TEXT NOT NULL,
  plate        TEXT NOT NULL,
  active       BOOLEAN NOT NULL DEFAULT true,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT vehicle_plate_unique UNIQUE (plate),
  CONSTRAINT vehicle_text CHECK (length(name) BETWEEN 2 AND 80 AND length(vehicle_type) BETWEEN 2 AND 40 AND length(plate) BETWEEN 2 AND 30)
);
CREATE TRIGGER trg_vehicles_updated BEFORE UPDATE ON public.vehicles FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
ALTER TABLE public.vehicles ENABLE ROW LEVEL SECURITY;

-- One shipment per order (FR-27 to FR-29). Created when staff confirm the delivery charge and dates.
CREATE TABLE public.shipments (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id             BIGINT NOT NULL REFERENCES public.orders(id),
  status               public.shipment_status NOT NULL DEFAULT 'scheduled',
  pickup_date          DATE NOT NULL,
  delivery_date        DATE NOT NULL,
  vehicle_id           BIGINT REFERENCES public.vehicles(id),
  -- filled by the farmer (FR-27)
  pickup_location      TEXT,
  pickup_window        TEXT,
  package_count        INTEGER,
  packaging_note       TEXT,
  ready_at             TIMESTAMPTZ,
  -- pickup record by staff (FR-28)
  picked_up_at         TIMESTAMPTZ,
  picked_package_count INTEGER,
  grade                TEXT,
  pickup_note          TEXT,
  pickup_proof_path    TEXT,                        -- object path in the private bucket delivery-proofs
  -- delivery (FR-29) and inspection time (FR-30, C4)
  delivered_at         TIMESTAMPTZ,
  recipient_name       TEXT,
  delivery_proof_path  TEXT,
  delivery_note        TEXT,
  inspection_deadline  TIMESTAMPTZ,
  transport_cost_poisha BIGINT,                     -- optional: our own cost (fuel, driver), to see the delivery profit
  created_by           BIGINT NOT NULL REFERENCES public.users(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT shipment_order_unique UNIQUE (order_id),
  CONSTRAINT shipment_dates        CHECK (delivery_date >= pickup_date),
  CONSTRAINT shipment_grade        CHECK (grade IS NULL OR grade IN ('A', 'B', 'C')),
  CONSTRAINT shipment_packages     CHECK ((package_count IS NULL OR package_count BETWEEN 1 AND 1000) AND (picked_package_count IS NULL OR picked_package_count BETWEEN 1 AND 1000)),
  CONSTRAINT shipment_texts        CHECK (length(coalesce(pickup_location, '')) <= 300 AND length(coalesce(pickup_window, '')) <= 100 AND length(coalesce(packaging_note, '')) <= 300
                                          AND length(coalesce(pickup_note, '')) <= 500 AND length(coalesce(recipient_name, '')) <= 100 AND length(coalesce(delivery_note, '')) <= 500),
  CONSTRAINT shipment_cost         CHECK (transport_cost_poisha IS NULL OR transport_cost_poisha BETWEEN 0 AND 9000000000000000),
  CONSTRAINT shipment_pickup_pair  CHECK ((status = 'scheduled') = (picked_up_at IS NULL)),
  CONSTRAINT shipment_delivered    CHECK ((status = 'delivered') = (delivered_at IS NOT NULL) AND (delivered_at IS NULL) = (inspection_deadline IS NULL)),
  CONSTRAINT shipment_proof        CHECK (status <> 'delivered' OR recipient_name IS NOT NULL OR delivery_proof_path IS NOT NULL)
);
CREATE INDEX idx_shipments_status ON public.shipments (status, id DESC);
CREATE INDEX idx_shipments_due    ON public.shipments (inspection_deadline) WHERE status = 'delivered';
CREATE TRIGGER trg_shipments_updated BEFORE UPDATE ON public.shipments FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
ALTER TABLE public.shipments ENABLE ROW LEVEL SECURITY;

-- Timestamped shipment history (FR-29). Append-only.
CREATE TABLE public.shipment_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id BIGINT NOT NULL REFERENCES public.shipments(id),
  order_id    BIGINT NOT NULL REFERENCES public.orders(id),
  actor_id    BIGINT NOT NULL REFERENCES public.users(id),
  actor_role  public.user_role NOT NULL,
  from_status public.shipment_status,
  to_status   public.shipment_status NOT NULL,
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_shipment_events_order ON public.shipment_events (order_id, id);
CREATE TRIGGER trg_shipment_events_append_only BEFORE UPDATE OR DELETE ON public.shipment_events FOR EACH ROW EXECUTE FUNCTION public.forbid_change();
ALTER TABLE public.shipment_events ENABLE ROW LEVEL SECURITY;

-- Real quantity found at pickup, one row per order line (never more than ordered: a bigger weight is NOT charged, DECISIONS #46).
CREATE TABLE public.pickup_items (
  order_item_id     BIGINT PRIMARY KEY REFERENCES public.order_items(id),
  order_id          BIGINT NOT NULL REFERENCES public.orders(id),
  ordered_quantity  NUMERIC(12,3) NOT NULL,
  actual_quantity   NUMERIC(12,3) NOT NULL,
  CONSTRAINT pickup_actual_range CHECK (actual_quantity >= 0 AND actual_quantity <= ordered_quantity)
);
CREATE INDEX idx_pickup_items_order ON public.pickup_items (order_id);
ALTER TABLE public.pickup_items ENABLE ROW LEVEL SECURITY;

-- The farmer's money facts of one order, written when the pickup is recorded.
CREATE TABLE public.settlements (
  order_id             BIGINT PRIMARY KEY REFERENCES public.orders(id),
  farmer_id            BIGINT NOT NULL REFERENCES public.farmer_profiles(user_id),
  ordered_value_poisha BIGINT NOT NULL,
  actual_value_poisha  BIGINT NOT NULL,             -- real quantity x price
  deduction_poisha     BIGINT NOT NULL DEFAULT 0,   -- flat transport deduction (setting at that time)
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT settlement_values CHECK (actual_value_poisha >= 0 AND actual_value_poisha <= ordered_value_poisha AND deduction_poisha >= 0)
);
ALTER TABLE public.settlements ENABLE ROW LEVEL SECURITY;

-- One complaint per order (FR-30). An open complaint stops the automatic acceptance and the payout.
CREATE TABLE public.complaints (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id          BIGINT NOT NULL REFERENCES public.orders(id),
  buyer_id          BIGINT NOT NULL REFERENCES public.buyer_profiles(user_id),
  kind              TEXT NOT NULL,
  details           TEXT NOT NULL,
  photo_path        TEXT,
  status            TEXT NOT NULL DEFAULT 'open',
  resolution        TEXT,
  refund_poisha     BIGINT,
  resolution_reason TEXT,
  resolved_by       BIGINT REFERENCES public.users(id),
  resolved_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT complaint_order_unique UNIQUE (order_id),
  CONSTRAINT complaint_kind    CHECK (kind IN ('missing_quantity', 'wrong_crop', 'damaged', 'spoiled', 'not_as_described')),
  CONSTRAINT complaint_details CHECK (length(details) BETWEEN 5 AND 1000),
  CONSTRAINT complaint_status  CHECK (status IN ('open', 'resolved')),
  CONSTRAINT complaint_closed  CHECK ((status = 'open') = (resolution IS NULL)
                                      AND (resolution IS NULL OR resolution IN ('refund', 'rejected'))
                                      AND (resolution IS NULL OR (resolved_by IS NOT NULL AND resolved_at IS NOT NULL AND length(coalesce(resolution_reason, '')) BETWEEN 3 AND 500))
                                      AND (refund_poisha IS NULL OR refund_poisha > 0))
);
ALTER TABLE public.complaints ENABLE ROW LEVEL SECURITY;

-- Where the farmer wants to be paid (FR-31). The number is encrypted like the farmer card number (Vault key), only the last 4 digits are shown.
CREATE TABLE public.payout_details (
  farmer_id          BIGINT PRIMARY KEY REFERENCES public.farmer_profiles(user_id),
  method             public.payout_method NOT NULL,
  account_name       TEXT NOT NULL,
  account_number_enc TEXT NOT NULL,
  account_last4      TEXT NOT NULL,
  bank_name          TEXT,
  branch_name        TEXT,
  verified           BOOLEAN NOT NULL DEFAULT false,
  verified_by        BIGINT REFERENCES public.users(id),
  verified_at        TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pd_texts    CHECK (length(account_name) BETWEEN 2 AND 100 AND length(coalesce(bank_name, '')) <= 100 AND length(coalesce(branch_name, '')) <= 100),
  CONSTRAINT pd_bank     CHECK ((method = 'bank') = (bank_name IS NOT NULL)),
  CONSTRAINT pd_verified CHECK (verified = (verified_by IS NOT NULL AND verified_at IS NOT NULL))
);
ALTER TABLE public.payout_details ENABLE ROW LEVEL SECURITY;

-- One payout per order (FR-32). Money is paid OUTSIDE the system; staff record it with the provider's reference.
CREATE TABLE public.payouts (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id      BIGINT NOT NULL REFERENCES public.orders(id),
  farmer_id     BIGINT NOT NULL REFERENCES public.farmer_profiles(user_id),
  amount_poisha BIGINT NOT NULL,
  status        public.payout_status NOT NULL DEFAULT 'pending',
  reference     TEXT,
  recorded_by   BIGINT REFERENCES public.users(id),
  paid_at       TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT payout_amount    CHECK (amount_poisha > 0 AND amount_poisha <= 9000000000000000),
  CONSTRAINT payout_reference CHECK (reference IS NULL OR length(reference) BETWEEN 3 AND 60),
  CONSTRAINT payout_paid      CHECK (status <> 'paid' OR (reference IS NOT NULL AND paid_at IS NOT NULL AND recorded_by IS NOT NULL))
);
-- a second payout for the same order is impossible, unless the first one was reversed
CREATE UNIQUE INDEX uq_payout_one_live_per_order ON public.payouts (order_id) WHERE status <> 'reversed';
CREATE INDEX idx_payouts_status ON public.payouts (status, id DESC);
CREATE INDEX idx_payouts_farmer ON public.payouts (farmer_id, id DESC);
CREATE TRIGGER trg_payouts_updated BEFORE UPDATE ON public.payouts FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
ALTER TABLE public.payouts ENABLE ROW LEVEL SECURITY;

CREATE TABLE public.payout_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payout_id   BIGINT NOT NULL REFERENCES public.payouts(id),
  actor_id    BIGINT REFERENCES public.users(id),            -- NULL = the system
  from_status public.payout_status,
  to_status   public.payout_status NOT NULL,
  reference   TEXT,
  reason      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_payout_events_payout ON public.payout_events (payout_id, id);
CREATE TRIGGER trg_payout_events_append_only BEFORE UPDATE OR DELETE ON public.payout_events FOR EACH ROW EXECUTE FUNCTION public.forbid_change();
ALTER TABLE public.payout_events ENABLE ROW LEVEL SECURITY;

-- =====================================================================================================
-- 3. Storage: private bucket for pickup / delivery / complaint photos (images only, 5 MB, 40 files per person)
-- =====================================================================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('delivery-proofs', 'delivery-proofs', false, 5 * 1024 * 1024, ARRAY['image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO NOTHING;

CREATE FUNCTION private.can_upload_proof(object_name text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.auth_id = auth.uid() AND u.status <> 'banned' AND u.role IN ('admin', 'operator', 'buyer'))
     AND (storage.foldername(object_name))[1] = auth.uid()::text
     AND (SELECT count(*) FROM storage.objects o WHERE o.bucket_id = 'delivery-proofs' AND (storage.foldername(o.name))[1] = auth.uid()::text) < 40
$$;

-- Read: staff, or the buyer / farmer of an order that points at this file (the path itself is never sent to a stranger).
CREATE FUNCTION private.can_view_proof(object_name text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u WHERE u.auth_id = auth.uid() AND u.status <> 'banned' AND (
      u.role IN ('admin', 'operator')
      OR EXISTS (SELECT 1 FROM public.shipments s JOIN public.orders o ON o.id = s.order_id
                  WHERE (s.pickup_proof_path = object_name OR s.delivery_proof_path = object_name) AND u.id IN (o.buyer_id, o.farmer_id))
      OR EXISTS (SELECT 1 FROM public.complaints c JOIN public.orders o ON o.id = c.order_id
                  WHERE c.photo_path = object_name AND u.id = o.buyer_id)))
$$;

CREATE POLICY delivery_proofs_upload ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'delivery-proofs' AND private.can_upload_proof(name));
CREATE POLICY delivery_proofs_read ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'delivery-proofs' AND private.can_view_proof(name));
GRANT EXECUTE ON FUNCTION private.can_upload_proof(text), private.can_view_proof(text) TO authenticated;

-- A proof path is accepted only if the file really exists in the CALLER's own folder of the bucket.
CREATE FUNCTION private.proof_ok(path text) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF path IS NULL THEN RETURN; END IF;
  IF (storage.foldername(path))[1] IS DISTINCT FROM auth.uid()::text
     OR NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'delivery-proofs' AND o.name = path) THEN
    PERFORM private.fail('INVALID_IMAGE', 400, NULL);
  END IF;
END $$;

-- =====================================================================================================
-- 4. Helpers (schema private)
-- =====================================================================================================
-- admin AND operator do the delivery work (FR-27); money actions stay admin-only
CREATE FUNCTION private.need_staff(u public.users) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM private.need_role(u, ARRAY['admin', 'operator']::public.user_role[]);
END $$;

-- BDT per kg of one route. NULL = the route is NOT supported. No route row = the default rate.
CREATE FUNCTION private.route_rate(pickup smallint, delivery smallint) RETURNS bigint LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN r.id IS NULL THEN (SELECT default_rate_poisha_per_kg FROM public.platform_settings WHERE id = 1)
              WHEN NOT r.supported THEN NULL
              ELSE coalesce(r.rate_poisha_per_kg, (SELECT default_rate_poisha_per_kg FROM public.platform_settings WHERE id = 1)) END
    FROM (SELECT 1) x LEFT JOIN public.delivery_routes r ON r.pickup_district_id = pickup AND r.delivery_district_id = delivery
$$;

-- Suggested delivery charge of an order: kg x rate of every line. Counted units (piece, dozen, bundle) have no weight: 1 kg per unit.
-- NULL = at least one line goes over an unsupported route.
CREATE FUNCTION private.suggest_charge(oid bigint) RETURNS bigint LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN count(*) = 0 OR bool_or(x.rate IS NULL) THEN NULL ELSE sum(round(x.kg * x.rate))::bigint END
    FROM (SELECT oi.quantity * coalesce(oi.unit_weight_kg, 1) AS kg,
                 private.route_rate(oi.pickup_district_id, o.delivery_district_id) AS rate
            FROM public.order_items oi JOIN public.orders o ON o.id = oi.order_id WHERE oi.order_id = oid) x
$$;

-- ---------- farmer money (one place, used by every page) ----------
-- commission of what the farmer still sells = (product - product refunds) x commission%
CREATE FUNCTION private.commission_now(pay public.payments) RETURNS bigint LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT round((pay.product_poisha - pay.refunded_product_poisha)::numeric * pay.commission_bps / 10000)::bigint
$$;
-- the flat transport deduction exists once the pickup was recorded (settlements row); it can never take more than the farmer's share
CREATE FUNCTION private.deduction_of(pay public.payments) RETURNS bigint LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT least(coalesce((SELECT s.deduction_poisha FROM public.settlements s WHERE s.order_id = pay.order_id), 0),
               (pay.product_poisha - pay.refunded_product_poisha) - private.commission_now(pay))
$$;
CREATE FUNCTION private.farmer_owed(pay public.payments) RETURNS bigint LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT (pay.product_poisha - pay.refunded_product_poisha) - private.commission_now(pay) - private.deduction_of(pay)
$$;

-- ---------- order finished by the buyer's acceptance ----------
-- one payout per order: created as `pending` when the order is accepted (buyer, auto, or admin resolution) and money is owed.
-- Callers hold the ORDER lock; the payment row is locked here (order -> payment -> payout).
CREATE FUNCTION private.make_payout(oid bigint) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE o public.orders; pay public.payments; net bigint; pid bigint;
BEGIN
  SELECT * INTO o FROM public.orders WHERE id = oid;
  SELECT * INTO pay FROM public.payments WHERE order_id = oid AND status IN ('paid', 'refunded') FOR UPDATE;
  IF pay.id IS NULL THEN RETURN; END IF;
  net := private.farmer_owed(pay);
  IF net > 0 AND NOT EXISTS (SELECT 1 FROM public.payouts WHERE order_id = oid AND status <> 'reversed') THEN
    INSERT INTO public.payouts (order_id, farmer_id, amount_poisha) VALUES (oid, o.farmer_id, net) RETURNING id INTO pid;
    INSERT INTO public.payout_events (payout_id, actor_id, from_status, to_status, reason) VALUES (pid, NULL, NULL, 'pending', 'ORDER_ACCEPTED');
  END IF;
END $$;

-- A refund changed the money: a payout that is still open (pending / failed) follows the new amount. Callers hold the payment lock.
CREATE FUNCTION private.sync_payout(oid bigint) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE pay public.payments; po public.payouts; net bigint;
BEGIN
  SELECT * INTO pay FROM public.payments WHERE order_id = oid AND status IN ('paid', 'refunded');
  SELECT * INTO po FROM public.payouts WHERE order_id = oid AND status IN ('pending', 'failed');
  IF pay.id IS NULL OR po.id IS NULL THEN RETURN; END IF;
  net := private.farmer_owed(pay);
  IF net <= 0 THEN
    UPDATE public.payouts SET status = 'reversed' WHERE id = po.id;
    INSERT INTO public.payout_events (payout_id, actor_id, from_status, to_status, reason) VALUES (po.id, NULL, po.status, 'reversed', 'NOTHING_TO_PAY');
  ELSIF net <> po.amount_poisha THEN
    UPDATE public.payouts SET amount_poisha = net WHERE id = po.id;
  END IF;
END $$;

CREATE FUNCTION private.complete_order(o public.orders, actor public.users, via text, why text) RETURNS public.orders
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE r public.orders;
BEGIN
  UPDATE public.orders SET status = 'completed', buyer_accepted_at = now(), accepted_via = via WHERE id = o.id RETURNING * INTO r;
  PERFORM private.order_event(o.id, actor, 'accepted', 'completed', why);
  PERFORM private.make_payout(o.id);
  RETURN r;
END $$;

-- Inspection time over and no complaint: the delivery is accepted by itself (C4), so the farmer's payout is never stuck.
-- There is no scheduler: this runs at the start of the functions that read orders / payouts (row lock + re-check = safe against races).
CREATE FUNCTION private.settle_order(oid bigint) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE o public.orders; buyer public.users;
BEGIN
  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  IF o.id IS NULL OR o.status <> 'accepted' THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.shipments s WHERE s.order_id = oid AND s.status = 'delivered' AND s.inspection_deadline <= now()) THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM public.complaints c WHERE c.order_id = oid) THEN RETURN; END IF;
  SELECT * INTO buyer FROM public.users WHERE id = o.buyer_id;
  PERFORM private.complete_order(o, buyer, 'auto', 'AUTO_ACCEPTED');
END $$;

CREATE FUNCTION private.settle_due() RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE r record;
BEGIN
  FOR r IN SELECT o.id FROM public.orders o JOIN public.shipments s ON s.order_id = o.id
            WHERE o.status = 'accepted' AND s.status = 'delivered' AND s.inspection_deadline <= now()
              AND NOT EXISTS (SELECT 1 FROM public.complaints c WHERE c.order_id = o.id)
            ORDER BY o.id LIMIT 100 LOOP
    PERFORM private.settle_order(r.id);
  END LOOP;
END $$;

-- ---------- refund with product / delivery parts (replaces the 015 version: one more argument) ----------
-- target: 'auto' = product money first, then delivery money | 'product' | 'delivery'. A cancel (order_cancelled) returns both in full.
DROP FUNCTION private.do_refund(public.payments, bigint, text, text, public.users);
CREATE FUNCTION private.do_refund(pay public.payments, amount bigint, why text, kind text, actor public.users, target text DEFAULT 'auto')
RETURNS public.payments LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE done public.payments; is_full boolean; rem_p bigint; rem_d bigint; pp bigint; dp bigint;
BEGIN
  IF pay.status <> 'paid' THEN PERFORM private.fail('INVALID_PAYMENT_STATE', 409, NULL); END IF;
  rem_p := pay.product_poisha - pay.refunded_product_poisha;
  rem_d := pay.platform_fee_poisha + pay.delivery_charge_poisha - pay.refunded_delivery_poisha;
  IF amount < 1 OR amount > rem_p + rem_d THEN PERFORM private.fail('REFUND_EXCEEDS_PAID', 409, NULL); END IF;
  IF target = 'product' THEN pp := amount; dp := 0;
  ELSIF target = 'delivery' THEN pp := 0; dp := amount;
  ELSIF kind = 'order_cancelled' THEN pp := rem_p; dp := rem_d;
  ELSE pp := least(amount, rem_p); dp := amount - pp;
  END IF;
  IF pp > rem_p OR dp > rem_d OR pp + dp <> amount THEN PERFORM private.fail('REFUND_EXCEEDS_PAID', 409, NULL); END IF;
  -- once the farmer is being paid (or was paid) the money cannot be taken back through a refund
  IF EXISTS (SELECT 1 FROM public.payouts WHERE order_id = pay.order_id AND status IN ('processing', 'paid')) THEN
    PERFORM private.fail('REFUND_AFTER_PAYOUT', 409, NULL);
  END IF;
  is_full := amount = pay.amount_poisha - pay.refunded_poisha;
  INSERT INTO public.refunds (payment_id, order_id, amount_poisha, reason, kind, reference, actor_id, product_part_poisha, delivery_part_poisha)
    VALUES (pay.id, pay.order_id, amount, why, kind, 'RFND-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)), actor.id, pp, dp);
  UPDATE public.payments
     SET refunded_poisha = refunded_poisha + amount,
         refunded_product_poisha = refunded_product_poisha + pp,
         refunded_delivery_poisha = refunded_delivery_poisha + dp,
         status = CASE WHEN is_full THEN 'refunded'::public.payment_status ELSE status END
   WHERE id = pay.id RETURNING * INTO done;
  PERFORM private.audit(actor.id, 'payment.refunded', 'payment', pay.id::text, why,
    jsonb_build_object('orderNo', private.order_no(pay.order_id), 'paymentNo', private.pay_no(pay.id), 'amountPoisha', amount,
                       'totalRefundedPoisha', done.refunded_poisha, 'full', is_full, 'kind', kind, 'productPart', pp, 'deliveryPart', dp));
  PERFORM private.sync_payout(pay.order_id);
  RETURN done;
END $$;

-- which step of the delivery work is this order in? (the staff board tabs)
CREATE FUNCTION private.delivery_stage(o public.orders, sh public.shipments, pay_status public.payment_status, has_complaint boolean) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE
    WHEN o.status = 'completed'                                  THEN 'done'
    WHEN o.status <> 'accepted'                                  THEN NULL
    WHEN sh.id IS NULL                                           THEN 'to_set'
    WHEN pay_status IS DISTINCT FROM 'paid'                      THEN 'await_pay'
    WHEN sh.status = 'scheduled' AND sh.vehicle_id IS NULL       THEN 'to_assign'
    WHEN sh.status = 'scheduled'                                 THEN 'to_pickup'
    WHEN sh.status <> 'delivered'                                THEN 'on_the_way'
    WHEN has_complaint                                           THEN 'complaint'
    ELSE 'inspection' END
$$;

-- =====================================================================================================
-- 5. Views used by many functions (replace the 015 / 014 versions; same names, more fields)
-- =====================================================================================================
CREATE FUNCTION private.settings_json(s public.platform_settings) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('commissionBps', s.commission_bps, 'updatedAt', s.updated_at,
    'updatedByName', (SELECT x.full_name FROM public.users x WHERE x.id = s.updated_by),
    'defaultRatePoisha', s.default_rate_poisha_per_kg, 'inspectionHours', s.inspection_hours,
    'transportDeductionPoisha', s.transport_deduction_poisha)
$$;

CREATE OR REPLACE FUNCTION private.payment_view(pay public.payments, viewer public.users) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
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
    v := v || jsonb_build_object('method', pay.method, 'platformFeePoisha', pay.platform_fee_poisha, 'deliveryChargePoisha', pay.delivery_charge_poisha,
                                 'amountPoisha', pay.amount_poisha, 'refundedPoisha', pay.refunded_poisha, 'reference', pay.reference,
                                 'failedReason', pay.failed_reason, 'refunds', refs);
  END IF;
  IF adm THEN
    v := v || jsonb_build_object('commissionBps', pay.commission_bps, 'commissionPoisha', pay.commission_poisha,
                                 'commissionNowPoisha', private.commission_now(pay), 'deductionPoisha', private.deduction_of(pay),
                                 'refundedProductPoisha', pay.refunded_product_poisha, 'refundedDeliveryPoisha', pay.refunded_delivery_poisha,
                                 'farmerNetPoisha', pay.farmer_net_poisha, 'farmerOwedPoisha', private.farmer_owed(pay));
  END IF;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION private.payment_card(pay public.payments) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE o public.orders;
BEGIN
  SELECT * INTO o FROM public.orders WHERE id = pay.order_id;
  RETURN jsonb_build_object(
    'id', pay.id, 'paymentNo', private.pay_no(pay.id), 'orderId', pay.order_id, 'orderNo', private.order_no(pay.order_id),
    'orderStatus', o.status,
    'buyerName', (SELECT bp.business_name FROM public.buyer_profiles bp WHERE bp.user_id = pay.buyer_id),
    'farmerName', (SELECT fp.full_name FROM public.farmer_profiles fp WHERE fp.user_id = o.farmer_id),
    'method', pay.method, 'status', pay.status, 'amountPoisha', pay.amount_poisha, 'refundedPoisha', pay.refunded_poisha,
    'platformFeePoisha', pay.platform_fee_poisha, 'deliveryChargePoisha', pay.delivery_charge_poisha, 'commissionPoisha', pay.commission_poisha,
    'farmerOwedPoisha', private.farmer_owed(pay),
    'createdAt', pay.created_at, 'paidAt', pay.paid_at);
END $$;

-- shipment + pickup record + timeline, for one viewer. Staff see the vehicle name and our transport cost; nobody gets a file path.
CREATE FUNCTION private.shipment_json(sh public.shipments, viewer public.users) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE staff boolean := viewer.role IN ('admin', 'operator'); v public.vehicles; its jsonb; evs jsonb;
BEGIN
  IF sh.id IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO v FROM public.vehicles WHERE id = sh.vehicle_id;
  SELECT coalesce(jsonb_agg(jsonb_build_object('orderItemId', pi.order_item_id, 'orderedQuantity', pi.ordered_quantity, 'actualQuantity', pi.actual_quantity)
                           ORDER BY pi.order_item_id), '[]') INTO its FROM public.pickup_items pi WHERE pi.order_id = sh.order_id;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'fromStatus', e.from_status, 'toStatus', e.to_status, 'note', e.note, 'createdAt', e.created_at,
                           'actorRole', e.actor_role,
                           'actorName', CASE WHEN staff THEN (SELECT x.full_name FROM public.users x WHERE x.id = e.actor_id) END) ORDER BY e.id), '[]') INTO evs
    FROM public.shipment_events e WHERE e.shipment_id = sh.id;
  RETURN jsonb_build_object(
    'id', sh.id, 'status', sh.status, 'pickupDate', sh.pickup_date, 'deliveryDate', sh.delivery_date,
    'vehicle', CASE WHEN v.id IS NULL THEN NULL ELSE jsonb_build_object('id', CASE WHEN staff THEN v.id END, 'name', CASE WHEN staff THEN v.name END,
                                                                          'type', v.vehicle_type, 'plate', v.plate) END,
    'pickupLocation', sh.pickup_location, 'pickupWindow', sh.pickup_window, 'packageCount', sh.package_count, 'packagingNote', sh.packaging_note, 'readyAt', sh.ready_at,
    'pickedUpAt', sh.picked_up_at, 'pickedPackageCount', sh.picked_package_count, 'grade', sh.grade, 'pickupNote', sh.pickup_note,
    'hasPickupProof', sh.pickup_proof_path IS NOT NULL,
    'deliveredAt', sh.delivered_at, 'recipientName', sh.recipient_name, 'deliveryNote', sh.delivery_note,
    'hasDeliveryProof', sh.delivery_proof_path IS NOT NULL, 'inspectionDeadline', sh.inspection_deadline,
    'transportCostPoisha', CASE WHEN staff THEN sh.transport_cost_poisha END,
    'items', its, 'events', evs);
END $$;

CREATE FUNCTION private.complaint_json(c public.complaints, viewer public.users) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE staff boolean := viewer.role IN ('admin', 'operator'); mine boolean := viewer.id = c.buyer_id;
BEGIN
  IF c.id IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('id', c.id, 'kind', c.kind, 'status', c.status, 'resolution', c.resolution, 'createdAt', c.created_at, 'resolvedAt', c.resolved_at,
    'details', CASE WHEN staff OR mine THEN c.details END, 'hasPhoto', (staff OR mine) AND c.photo_path IS NOT NULL,
    'refundPoisha', CASE WHEN staff OR mine THEN c.refund_poisha END,
    'resolutionReason', CASE WHEN staff THEN c.resolution_reason END);
END $$;

CREATE OR REPLACE FUNCTION private.order_card(o public.orders, viewer public.users) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE names jsonb; n int; pay public.payments; sh public.shipments; cmp boolean;
BEGIN
  SELECT count(*), coalesce(jsonb_agg(jsonb_build_object('en', crop_name_en, 'bn', crop_name_bn) ORDER BY id) FILTER (WHERE rn <= 3), '[]') INTO n, names
  FROM (SELECT oi.*, row_number() OVER (ORDER BY oi.id) AS rn FROM public.order_items oi WHERE oi.order_id = o.id) q;
  pay := private.latest_payment(o.id);
  SELECT * INTO sh FROM public.shipments WHERE order_id = o.id;
  cmp := EXISTS (SELECT 1 FROM public.complaints c WHERE c.order_id = o.id AND c.status = 'open');
  RETURN jsonb_build_object(
    'id', o.id, 'orderNo', private.order_no(o.id), 'status', o.status, 'subtotalPoisha', o.subtotal_poisha,
    'createdAt', o.created_at, 'updatedAt', o.updated_at,
    'buyerName', (SELECT bp.business_name FROM public.buyer_profiles bp WHERE bp.user_id = o.buyer_id),
    'farmerName', (SELECT fp.full_name FROM public.farmer_profiles fp WHERE fp.user_id = o.farmer_id),
    'itemCount', n, 'crops', names,
    'paymentStatus', pay.status, 'refundedPoisha', coalesce(pay.refunded_poisha, 0),
    'deliveryChargePoisha', CASE WHEN viewer.id = o.farmer_id THEN NULL ELSE o.delivery_charge_poisha END,   -- HarvestX income, not the farmer's business
    'shipmentStatus', sh.status, 'stage', private.delivery_stage(o, sh, pay.status, cmp),
    'deliveryDate', sh.delivery_date,
    'unseen', CASE WHEN viewer.id = o.buyer_id THEN o.status <> o.buyer_seen_status ELSE false END,
    'needsAction', viewer.id = o.farmer_id AND (o.status = 'placed'
                     OR (o.status = 'accepted' AND sh.status = 'scheduled' AND pay.status = 'paid' AND sh.ready_at IS NULL)));
END $$;

CREATE OR REPLACE FUNCTION private.order_detail(o public.orders, viewer public.users, names boolean) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE items jsonb; events jsonb; d public.districts; up public.upazilas; pay public.payments; fm jsonb := NULL; bps int; comm bigint;
        sh public.shipments; cm public.complaints; po public.payouts; payout_json jsonb := NULL;
        staff boolean := viewer.role IN ('admin', 'operator'); adm boolean := viewer.role = 'admin';
        is_buyer boolean := viewer.id = o.buyer_id; is_farmer boolean := viewer.id = o.farmer_id; scheduled boolean; paid boolean;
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
  SELECT * INTO sh FROM public.shipments WHERE order_id = o.id;
  SELECT * INTO cm FROM public.complaints WHERE order_id = o.id;
  SELECT * INTO po FROM public.payouts WHERE order_id = o.id AND status <> 'reversed';
  scheduled := coalesce(sh.status = 'scheduled', false);
  paid := coalesce(pay.status = 'paid', false);

  IF is_farmer AND o.status IN ('accepted', 'completed') THEN
    IF pay.id IS NOT NULL AND pay.status <> 'failed' THEN
      fm := jsonb_build_object('commissionBps', pay.commission_bps, 'commissionPoisha', private.commission_now(pay), 'deductionPoisha', private.deduction_of(pay),
              'netPoisha', private.farmer_owed(pay), 'paid', pay.status IN ('paid', 'refunded'));
    ELSE
      -- not paid yet: an ESTIMATE from the current commission setting (DECISIONS #42)
      SELECT commission_bps INTO bps FROM public.platform_settings WHERE id = 1;
      comm := round(o.subtotal_poisha::numeric * bps / 10000)::bigint;
      fm := jsonb_build_object('commissionBps', bps, 'commissionPoisha', comm, 'deductionPoisha', 0, 'netPoisha', o.subtotal_poisha - comm, 'paid', false);
    END IF;
  END IF;
  IF po.id IS NOT NULL AND (is_farmer OR adm) THEN
    payout_json := jsonb_build_object('id', po.id, 'status', po.status, 'amountPoisha', po.amount_poisha, 'paidAt', po.paid_at, 'reference', po.reference);
  END IF;

  RETURN private.order_card(o, viewer) || jsonb_build_object(
    'statusReason', o.status_reason, 'buyerNote', o.buyer_note,
    'deliveryLabel', o.delivery_label, 'deliveryLine', o.delivery_line,
    'deliveryDistrictNameEn', d.name_en, 'deliveryDistrictNameBn', d.name_bn,
    'deliveryUpazilaNameEn', up.name_en, 'deliveryUpazilaNameBn', up.name_bn,
    'items', items, 'events', events,
    'payment', private.payment_view(pay, viewer), 'farmerMoney', fm,
    'shipment', private.shipment_json(sh, viewer), 'complaint', private.complaint_json(cm, viewer), 'payout', payout_json,
    'acceptedAt', o.buyer_accepted_at, 'acceptedVia', o.accepted_via,
    'suggestedChargePoisha', CASE WHEN staff THEN private.suggest_charge(o.id) END,
    'awaitingDeliveryCharge', is_buyer AND o.status = 'accepted' AND o.delivery_charge_poisha IS NULL AND pay.id IS NULL,
    'canPay',     is_buyer AND o.status = 'accepted' AND o.delivery_charge_poisha IS NOT NULL AND (pay.id IS NULL OR pay.status IN ('failed', 'pending')),
    'canCancel',  is_buyer AND o.status = 'placed',
    'canAccept',  is_farmer AND o.status = 'placed',
    'canReject',  is_farmer AND o.status = 'placed',
    'canAdminCancel',   adm AND o.status IN ('placed', 'accepted') AND (sh.id IS NULL OR scheduled),
    'canAdminComplete', false,                                    -- replaced by the delivery flow (DECISIONS #45)
    'canStaffSetDelivery', staff AND o.status = 'accepted' AND (sh.id IS NULL OR scheduled) AND (pay.id IS NULL OR pay.status = 'failed'),
    'canStaffAssign',   staff AND o.status = 'accepted' AND scheduled AND paid,
    'canStaffPickup',   staff AND o.status = 'accepted' AND scheduled AND paid AND sh.ready_at IS NOT NULL AND sh.vehicle_id IS NOT NULL,
    'canStaffUpdate',   staff AND o.status = 'accepted' AND coalesce(sh.status IN ('picked_up', 'in_transit', 'delivery_attempted', 'delivery_exception'), false),
    'canFarmerPickup',  is_farmer AND o.status = 'accepted' AND scheduled,
    'canFarmerReady',   is_farmer AND o.status = 'accepted' AND scheduled AND paid AND sh.ready_at IS NULL,
    'canBuyerAccept',   is_buyer AND o.status = 'accepted' AND coalesce(sh.status = 'delivered', false) AND cm.id IS NULL,
    'canBuyerReport',   is_buyer AND o.status = 'accepted' AND coalesce(sh.status = 'delivered', false) AND cm.id IS NULL AND coalesce(now() <= sh.inspection_deadline, false),
    'canResolve',       adm AND coalesce(cm.status = 'open', false));
END $$;

-- =====================================================================================================
-- 6. Changed functions from 014 / 015 (same names and signatures, so the grants stay)
-- =====================================================================================================
-- place_order: a cart line over an UNSUPPORTED route is refused BEFORE the order exists (FR-26). Everything else is as in 014.
CREATE OR REPLACE FUNCTION public.place_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; aid bigint; a public.addresses; note text; probs jsonb; n int; fr record; it record; oid bigint; sub bigint; made jsonb := '[]';
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  PERFORM private.need_active(u);
  aid := private.j_int(p, 'addressId', 1, 9007199254740991);
  note := private.j_text(p, 'note', 1, 500, false);
  PERFORM 1 FROM public.users WHERE id = u.id FOR UPDATE;
  SELECT * INTO a FROM public.addresses WHERE id = aid AND user_id = u.id;
  IF a.id IS NULL THEN PERFORM private.fail('ADDRESS_NOT_FOUND', 404, NULL); END IF;

  SELECT count(*) INTO n FROM public.cart_items WHERE buyer_id = u.id;
  IF n = 0 THEN PERFORM private.fail('CART_EMPTY', 409, NULL); END IF;

  PERFORM 1 FROM public.listings WHERE id IN (SELECT listing_id FROM public.cart_items WHERE buyer_id = u.id) ORDER BY id FOR UPDATE;

  SELECT coalesce(jsonb_agg(jsonb_build_object('listingId', l.id, 'issue', private.cart_issue(l, fu.status, ci.quantity)) ORDER BY l.id), '[]') INTO probs
  FROM public.cart_items ci JOIN public.listings l ON l.id = ci.listing_id JOIN public.users fu ON fu.id = l.farmer_id
  WHERE ci.buyer_id = u.id AND private.cart_issue(l, fu.status, ci.quantity) IS NOT NULL;
  IF jsonb_array_length(probs) > 0 THEN PERFORM private.fail('CART_HAS_PROBLEMS', 409, probs); END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object('listingId', l.id, 'issue', 'ROUTE_NOT_SUPPORTED') ORDER BY l.id), '[]') INTO probs
  FROM public.cart_items ci JOIN public.listings l ON l.id = ci.listing_id
  WHERE ci.buyer_id = u.id AND private.route_rate(l.district_id::smallint, a.district_id::smallint) IS NULL;
  IF jsonb_array_length(probs) > 0 THEN PERFORM private.fail('ROUTE_NOT_SUPPORTED', 409, probs); END IF;

  FOR fr IN SELECT DISTINCT l.farmer_id FROM public.cart_items ci JOIN public.listings l ON l.id = ci.listing_id WHERE ci.buyer_id = u.id ORDER BY 1 LOOP
    SELECT sum(private.line_total(ci.quantity, l.asking_price_poisha)) INTO sub
    FROM public.cart_items ci JOIN public.listings l ON l.id = ci.listing_id WHERE ci.buyer_id = u.id AND l.farmer_id = fr.farmer_id;
    INSERT INTO public.orders (buyer_id, farmer_id, subtotal_poisha, delivery_label, delivery_line, delivery_district_id, delivery_upazila_id, buyer_note)
    VALUES (u.id, fr.farmer_id, sub, a.label, a.address_line, a.district_id, a.upazila_id, note) RETURNING id INTO oid;

    FOR it IN SELECT ci.quantity AS qty, l.id AS lid, l.crop_id, c.name_en, c.name_bn, l.variety, l.unit, l.unit_weight_kg,
                     l.district_id, l.asking_price_poisha AS price
              FROM public.cart_items ci JOIN public.listings l ON l.id = ci.listing_id JOIN public.crops c ON c.id = l.crop_id
              WHERE ci.buyer_id = u.id AND l.farmer_id = fr.farmer_id ORDER BY l.id LOOP
      UPDATE public.listings SET quantity_available = quantity_available - it.qty WHERE id = it.lid AND quantity_available >= it.qty;
      IF NOT FOUND THEN PERFORM private.fail('NOT_ENOUGH_STOCK', 409, NULL); END IF;
      INSERT INTO public.order_items (order_id, listing_id, crop_id, crop_name_en, crop_name_bn, variety, unit, unit_weight_kg,
                                      pickup_district_id, quantity, unit_price_poisha, line_total_poisha)
      VALUES (oid, it.lid, it.crop_id, it.name_en, it.name_bn, it.variety, it.unit, it.unit_weight_kg,
              it.district_id, it.qty, it.price, private.line_total(it.qty, it.price));
    END LOOP;
    PERFORM private.order_event(oid, u, NULL, 'placed', NULL);
    made := made || jsonb_build_object('id', oid, 'orderNo', private.order_no(oid), 'farmerId', fr.farmer_id, 'subtotalPoisha', sub);
  END LOOP;

  DELETE FROM public.cart_items WHERE buyer_id = u.id;
  RETURN jsonb_build_object('orders', made);
END $$;

-- accept: the route is checked again (the admin may have closed it since the order was placed)
CREATE OR REPLACE FUNCTION public.farmer_accept_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['farmer']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  SELECT * INTO o FROM public.orders WHERE id = oid AND farmer_id = u.id FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'placed' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  IF private.suggest_charge(o.id) IS NULL THEN PERFORM private.fail('ROUTE_NOT_SUPPORTED', 409, NULL); END IF;
  UPDATE public.orders SET status = 'accepted' WHERE id = o.id RETURNING * INTO o;
  PERFORM private.order_event(o.id, u, 'placed', 'accepted', NULL);
  RETURN jsonb_build_object('order', private.order_detail(o, u, false));
END $$;

-- get_order: first let finished inspection times become "accepted" (see settle_due)
CREATE OR REPLACE FUNCTION public.get_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint;
BEGIN
  u := private.cur_user(true);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  PERFORM private.settle_due();
  SELECT * INTO o FROM public.orders WHERE id = oid AND u.id IN (buyer_id, farmer_id);
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF u.id = o.buyer_id AND o.status <> o.buyer_seen_status THEN
    UPDATE public.orders SET buyer_seen_status = status WHERE id = o.id RETURNING * INTO o;
  END IF;
  RETURN jsonb_build_object('order', private.order_detail(o, u, false));
END $$;

-- pay_order: the buyer pays product + the delivery charge that staff confirmed. No charge yet = no payment.
CREATE OR REPLACE FUNCTION public.pay_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; m text; sim boolean; ikey text; pay public.payments; bps int; comm bigint; g jsonb; oref text;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  oid  := private.j_int(p, 'orderId', 1, 9007199254740991);
  m    := private.j_enum(p, 'method', ARRAY['bkash', 'nagad', 'card']);
  sim  := coalesce(private.j_bool(p, 'simulateFailure'), false);
  ikey := private.j_text(p, 'idempotencyKey', 8, 64, false);

  SELECT * INTO o FROM public.orders WHERE id = oid AND buyer_id = u.id FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;

  IF ikey IS NOT NULL THEN
    SELECT * INTO pay FROM public.payments WHERE order_id = o.id AND idempotency_key = ikey;
    IF pay.id IS NOT NULL THEN
      RETURN jsonb_build_object('payment', private.payment_view(pay, u), 'order', private.order_detail(o, u, false), 'replayed', true);
    END IF;
  END IF;

  SELECT * INTO pay FROM public.payments WHERE order_id = o.id AND status IN ('pending', 'paid', 'refunded') FOR UPDATE;
  IF pay.status = 'paid'     THEN PERFORM private.fail('ORDER_ALREADY_PAID', 409, NULL); END IF;
  IF pay.status = 'refunded' THEN PERFORM private.fail('PAYMENT_REFUNDED', 409, NULL); END IF;
  IF o.status <> 'accepted'  THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  IF o.delivery_charge_poisha IS NULL THEN PERFORM private.fail('DELIVERY_CHARGE_REQUIRED', 409, NULL); END IF;

  IF pay.id IS NULL THEN
    SELECT commission_bps INTO bps FROM public.platform_settings WHERE id = 1;
    comm := round(o.subtotal_poisha::numeric * bps / 10000)::bigint;       -- commission is on the PRODUCT value only (C3)
    INSERT INTO public.payments (order_id, buyer_id, method, product_poisha, platform_fee_poisha, delivery_charge_poisha, amount_poisha,
                                 commission_bps, commission_poisha, farmer_net_poisha, idempotency_key)
      VALUES (o.id, u.id, m::public.payment_method, o.subtotal_poisha, 0, o.delivery_charge_poisha, o.subtotal_poisha + o.delivery_charge_poisha,
              bps, comm, o.subtotal_poisha - comm, ikey)
      RETURNING * INTO pay;
  ELSE
    UPDATE public.payments SET method = m::public.payment_method, idempotency_key = coalesce(ikey, idempotency_key)
     WHERE id = pay.id RETURNING * INTO pay;
  END IF;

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

-- admin_list_payments: the totals use the one money rule (farmer_owed); the rest is as in 015
CREATE OR REPLACE FUNCTION public.admin_list_payments(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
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
      'collectedPoisha',      coalesce(sum(s.amount_poisha), 0),
      'refundedPoisha',       coalesce(sum(s.refunded_poisha), 0),
      'owedToFarmersPoisha',  coalesce(sum(s.f), 0),
      'platformIncomePoisha', coalesce(sum(s.amount_poisha - s.refunded_poisha - s.f), 0)) INTO totals
  FROM (SELECT x.amount_poisha, x.refunded_poisha, private.farmer_owed(x) AS f FROM public.payments x WHERE x.status IN ('paid', 'refunded')) s;
  RETURN jsonb_build_object('payments', rows, 'hasMore', more, 'counts', counts, 'totals', totals);
END $$;

-- admin_refund: optional `target` = product | delivery (default: product money first, then delivery money)
CREATE OR REPLACE FUNCTION public.admin_refund(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; pay public.payments; pid bigint; why text; amt bigint; tgt text;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  pid := private.j_int(p, 'paymentId', 1, 9007199254740991);
  why := private.j_text(p, 'reason', 3, 500, true);
  amt := private.j_int(p, 'amountPoisha', 1, 9000000000000000, false);
  tgt := private.j_enum(p, 'target', ARRAY['auto', 'product', 'delivery'], false, 'auto');
  SELECT * INTO pay FROM public.payments WHERE id = pid FOR UPDATE;
  IF pay.id IS NULL THEN PERFORM private.fail('PAYMENT_NOT_FOUND', 404, NULL); END IF;
  IF pay.status <> 'paid' THEN PERFORM private.fail('INVALID_PAYMENT_STATE', 409, NULL); END IF;
  IF amt IS NULL THEN
    amt := CASE tgt WHEN 'product'  THEN pay.product_poisha - pay.refunded_product_poisha
                    WHEN 'delivery' THEN pay.platform_fee_poisha + pay.delivery_charge_poisha - pay.refunded_delivery_poisha
                    ELSE pay.amount_poisha - pay.refunded_poisha END;
    IF amt < 1 THEN PERFORM private.fail('REFUND_EXCEEDS_PAID', 409, NULL); END IF;
  END IF;
  pay := private.do_refund(pay, amt, why, 'manual', u, tgt);
  RETURN jsonb_build_object('payment', private.payment_card(pay) || private.payment_view(pay, u));
END $$;

-- admin_cancel_order: not after the pickup was recorded (then use a complaint or a refund). Refund of a paid order as in 015.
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
  IF EXISTS (SELECT 1 FROM public.shipments s WHERE s.order_id = o.id AND s.status <> 'scheduled') THEN PERFORM private.fail('SHIPMENT_STARTED', 409, NULL); END IF;
  prev := o.status;
  UPDATE public.orders SET status = 'cancelled', status_reason = why WHERE id = o.id RETURNING * INTO o;
  PERFORM private.release_stock(o.id);
  PERFORM private.order_event(o.id, u, prev, 'cancelled', why);

  SELECT * INTO pay FROM public.payments WHERE order_id = o.id AND status IN ('pending', 'paid') FOR UPDATE;
  IF pay.status = 'pending' THEN
    UPDATE public.payments SET status = 'failed', failed_reason = 'ORDER_CANCELLED' WHERE id = pay.id;
  ELSIF pay.status = 'paid' THEN
    back := pay.amount_poisha - pay.refunded_poisha;
    pay := private.do_refund(pay, back, why, 'order_cancelled', u);
  END IF;

  PERFORM private.audit(u.id, 'order.admin_cancelled', 'order', o.id::text, why,
    jsonb_build_object('from', prev, 'orderNo', private.order_no(o.id), 'refundedPoisha', back));
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- The demo shortcut is retired: an order is completed by the buyer's acceptance (or the end of the inspection time).
CREATE OR REPLACE FUNCTION public.admin_complete_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  PERFORM private.j_int(p, 'orderId', 1, 9007199254740991);
  PERFORM private.fail('USE_DELIVERY_FLOW', 409, NULL);
  RETURN NULL;
END $$;

-- settings: one JSON shape for all three functions (commission + delivery settings)
CREATE OR REPLACE FUNCTION public.admin_get_settings() RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; s public.platform_settings;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  SELECT * INTO s FROM public.platform_settings WHERE id = 1;
  RETURN jsonb_build_object('settings', private.settings_json(s));
END $$;

CREATE OR REPLACE FUNCTION public.admin_set_commission(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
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
  RETURN jsonb_build_object('settings', private.settings_json(s));
END $$;

-- delivery settings (any of the three, at least one): default rate per kg, inspection hours, flat transport deduction. Audited.
CREATE FUNCTION public.admin_set_delivery_settings(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; s public.platform_settings; old public.platform_settings; rate bigint; hrs bigint; ded bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  rate := private.j_int(p, 'defaultRatePoisha', 0, 10000000, false);
  hrs  := private.j_int(p, 'inspectionHours', 1, 720, false);
  ded  := private.j_int(p, 'transportDeductionPoisha', 0, 100000000, false);
  IF rate IS NULL AND hrs IS NULL AND ded IS NULL THEN PERFORM private.invalid('defaultRatePoisha', 'REQUIRED'); END IF;
  SELECT * INTO old FROM public.platform_settings WHERE id = 1 FOR UPDATE;
  UPDATE public.platform_settings
     SET default_rate_poisha_per_kg = coalesce(rate, default_rate_poisha_per_kg),
         inspection_hours = coalesce(hrs, inspection_hours),
         transport_deduction_poisha = coalesce(ded, transport_deduction_poisha),
         updated_by = u.id, updated_at = now()
   WHERE id = 1 RETURNING * INTO s;
  IF (s.default_rate_poisha_per_kg, s.inspection_hours, s.transport_deduction_poisha) IS DISTINCT FROM
     (old.default_rate_poisha_per_kg, old.inspection_hours, old.transport_deduction_poisha) THEN
    PERFORM private.audit(u.id, 'settings.delivery_changed', 'platform_settings', '1', NULL,
      jsonb_build_object('fromRate', old.default_rate_poisha_per_kg, 'toRate', s.default_rate_poisha_per_kg,
                         'fromHours', old.inspection_hours, 'toHours', s.inspection_hours,
                         'fromDeduction', old.transport_deduction_poisha, 'toDeduction', s.transport_deduction_poisha));
  END IF;
  RETURN jsonb_build_object('settings', private.settings_json(s));
END $$;

-- =====================================================================================================
-- 7. API: delivery (staff = admin or operator). Routes, vehicles, the staff board.
-- =====================================================================================================
CREATE FUNCTION public.admin_list_routes() RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; rows jsonb; dflt bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  SELECT default_rate_poisha_per_kg INTO dflt FROM public.platform_settings WHERE id = 1;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id, 'pickupDistrictId', r.pickup_district_id, 'deliveryDistrictId', r.delivery_district_id,
      'pickupNameEn', pd.name_en, 'pickupNameBn', pd.name_bn, 'deliveryNameEn', dd.name_en, 'deliveryNameBn', dd.name_bn,
      'ratePoisha', r.rate_poisha_per_kg, 'supported', r.supported, 'updatedAt', r.updated_at) ORDER BY pd.name_en, dd.name_en), '[]') INTO rows
  FROM public.delivery_routes r
  JOIN public.districts pd ON pd.id = r.pickup_district_id
  JOIN public.districts dd ON dd.id = r.delivery_district_id;
  RETURN jsonb_build_object('routes', rows, 'defaultRatePoisha', dflt);
END $$;

-- create or change one route. ratePoisha NULL = use the default rate; supported = false closes the route (FR-26).
CREATE FUNCTION public.admin_save_route(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; pk bigint; dl bigint; rate bigint; sup boolean; r public.delivery_routes;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  pk   := private.j_int(p, 'pickupDistrictId', 1, 32767);
  dl   := private.j_int(p, 'deliveryDistrictId', 1, 32767);
  rate := private.j_int(p, 'ratePoisha', 0, 10000000, false);
  sup  := coalesce(private.j_bool(p, 'supported'), true);
  IF NOT EXISTS (SELECT 1 FROM public.districts WHERE id = pk) THEN PERFORM private.invalid('pickupDistrictId', 'NOT_FOUND'); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.districts WHERE id = dl) THEN PERFORM private.invalid('deliveryDistrictId', 'NOT_FOUND'); END IF;
  INSERT INTO public.delivery_routes (pickup_district_id, delivery_district_id, rate_poisha_per_kg, supported, updated_by)
    VALUES (pk, dl, rate, sup, u.id)
  ON CONFLICT (pickup_district_id, delivery_district_id)
    DO UPDATE SET rate_poisha_per_kg = excluded.rate_poisha_per_kg, supported = excluded.supported, updated_by = u.id, updated_at = now()
  RETURNING * INTO r;
  PERFORM private.audit(u.id, 'delivery.route_saved', 'delivery_route', r.id::text, NULL,
    jsonb_build_object('pickupDistrictId', pk, 'deliveryDistrictId', dl, 'ratePoisha', rate, 'supported', sup));
  RETURN public.admin_list_routes();
END $$;

CREATE FUNCTION public.staff_list_vehicles() RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; rows jsonb;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', v.id, 'name', v.name, 'vehicleType', v.vehicle_type, 'plate', v.plate, 'active', v.active) ORDER BY v.active DESC, v.id), '[]') INTO rows
  FROM public.vehicles v;
  RETURN jsonb_build_object('vehicles', rows);
END $$;

CREATE FUNCTION public.staff_save_vehicle(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; vid bigint; nm text; ty text; pl text; act boolean;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  vid := private.j_int(p, 'vehicleId', 1, 9007199254740991, false);
  nm  := private.j_text(p, 'name', 2, 80, true);
  ty  := private.j_text(p, 'vehicleType', 2, 40, true);
  pl  := upper(private.j_text(p, 'plate', 2, 30, true));
  act := coalesce(private.j_bool(p, 'active'), true);
  BEGIN
    IF vid IS NULL THEN
      INSERT INTO public.vehicles (name, vehicle_type, plate, active) VALUES (nm, ty, pl, act);
    ELSE
      UPDATE public.vehicles SET name = nm, vehicle_type = ty, plate = pl, active = act WHERE id = vid;
      IF NOT FOUND THEN PERFORM private.fail('VEHICLE_NOT_FOUND', 404, NULL); END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    PERFORM private.invalid('plate', 'ALREADY_EXISTS');
  END;
  RETURN public.staff_list_vehicles();
END $$;

-- One order for staff (admin or operator), with everybody's names in the history.
CREATE FUNCTION public.staff_get_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  PERFORM private.settle_due();
  SELECT * INTO o FROM public.orders WHERE id = oid;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- The staff board. stage = to_set | await_pay | to_assign | to_pickup | on_the_way | inspection | complaint | done (default: all that need work).
CREATE FUNCTION public.staff_list_deliveries(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; stg text; q text; pat text; qid bigint; before_id bigint; lim int; rows jsonb; counts jsonb; more boolean; ids bigint[];
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  stg := private.j_enum(p, 'stage', ARRAY['to_set', 'await_pay', 'to_assign', 'to_pickup', 'on_the_way', 'inspection', 'complaint', 'done'], false);
  q := private.j_text(p, 'q', 1, 80, false);
  before_id := private.j_int(p, 'beforeId', 1, 9007199254740991, false);
  lim := coalesce(private.j_int(p, 'limit', 1, 100, false), 50);
  PERFORM private.settle_due();
  IF q IS NOT NULL THEN
    pat := private.like_pattern(q);
    IF q ~* '^(hx-?)?[0-9]{1,15}$' THEN qid := regexp_replace(q, '[^0-9]', '', 'g')::bigint; END IF;
  END IF;

  -- the stage of every accepted / completed order (computed twice: for the tab counts and for the page)
  WITH st AS (
    SELECT o.id, private.delivery_stage(o, sh, (SELECT pp.status FROM public.payments pp WHERE pp.order_id = o.id ORDER BY (pp.status = 'failed'), pp.id DESC LIMIT 1),
                                        EXISTS (SELECT 1 FROM public.complaints c WHERE c.order_id = o.id AND c.status = 'open')) AS stage
      FROM public.orders o LEFT JOIN public.shipments sh ON sh.order_id = o.id WHERE o.status IN ('accepted', 'completed'))
  SELECT coalesce(jsonb_object_agg(x.stage, x.n), '{}') INTO counts FROM (SELECT stage, count(*) AS n FROM st GROUP BY stage) x;

  WITH st AS (
    SELECT o.id, private.delivery_stage(o, sh, (SELECT pp.status FROM public.payments pp WHERE pp.order_id = o.id ORDER BY (pp.status = 'failed'), pp.id DESC LIMIT 1),
                                        EXISTS (SELECT 1 FROM public.complaints c WHERE c.order_id = o.id AND c.status = 'open')) AS stage
      FROM public.orders o LEFT JOIN public.shipments sh ON sh.order_id = o.id WHERE o.status IN ('accepted', 'completed'))
  SELECT array_agg(t.id ORDER BY t.id DESC) INTO ids FROM (
    SELECT o2.id FROM public.orders o2
    JOIN st hs ON hs.id = o2.id
    LEFT JOIN public.buyer_profiles bp ON bp.user_id = o2.buyer_id
    LEFT JOIN public.farmer_profiles fp ON fp.user_id = o2.farmer_id
    WHERE (stg IS NULL OR hs.stage = stg)
      AND (stg IS NOT NULL OR hs.stage <> 'done')
      AND (before_id IS NULL OR o2.id < before_id)
      AND (q IS NULL OR o2.id = qid OR bp.business_name ILIKE pat OR fp.full_name ILIKE pat)
    ORDER BY o2.id DESC LIMIT lim + 1) t;
  more := coalesce(array_length(ids, 1), 0) > lim;
  IF more THEN ids := ids[1:lim]; END IF;
  SELECT coalesce(jsonb_agg(private.order_card(o, u) ORDER BY o.id DESC), '[]') INTO rows FROM public.orders o WHERE o.id = ANY (coalesce(ids, '{}'));
  RETURN jsonb_build_object('orders', rows, 'hasMore', more, 'counts', counts);
END $$;

-- Step 1: staff confirm the delivery charge and the dates (FR-26). Before the buyer pays. The suggested charge is prefilled by the page.
-- Once a payment exists (pending / paid / refunded) the charge is locked: the buyer must pay exactly what was confirmed.
CREATE FUNCTION public.staff_set_delivery(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; charge bigint; pdate date; ddate date; sug bigint; sh public.shipments; old bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  oid    := private.j_int(p, 'orderId', 1, 9007199254740991);
  charge := private.j_int(p, 'chargePoisha', 0, 9000000000000000, false);
  pdate  := private.j_date(p, 'pickupDate', true);
  ddate  := private.j_date(p, 'deliveryDate', true);
  IF ddate < pdate THEN PERFORM private.invalid('deliveryDate', 'BEFORE_PICKUP'); END IF;
  IF pdate < (now() AT TIME ZONE 'Asia/Dhaka')::date THEN PERFORM private.invalid('pickupDate', 'IN_THE_PAST'); END IF;
  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'accepted' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  IF EXISTS (SELECT 1 FROM public.payments WHERE order_id = o.id AND status IN ('pending', 'paid', 'refunded')) THEN PERFORM private.fail('CHARGE_LOCKED', 409, NULL); END IF;
  SELECT * INTO sh FROM public.shipments WHERE order_id = o.id FOR UPDATE;
  IF sh.id IS NOT NULL AND sh.status <> 'scheduled' THEN PERFORM private.fail('SHIPMENT_STARTED', 409, NULL); END IF;
  sug := private.suggest_charge(o.id);
  IF charge IS NULL THEN
    IF sug IS NULL THEN PERFORM private.fail('ROUTE_NOT_SUPPORTED', 409, NULL); END IF;
    charge := sug;
  END IF;
  old := o.delivery_charge_poisha;
  UPDATE public.orders SET delivery_charge_poisha = charge, delivery_charge_set_by = u.id, delivery_charge_set_at = now() WHERE id = o.id RETURNING * INTO o;
  IF sh.id IS NULL THEN
    INSERT INTO public.shipments (order_id, pickup_date, delivery_date, created_by) VALUES (o.id, pdate, ddate, u.id) RETURNING * INTO sh;
    INSERT INTO public.shipment_events (shipment_id, order_id, actor_id, actor_role, from_status, to_status, note) VALUES (sh.id, o.id, u.id, u.role, NULL, 'scheduled', NULL);
  ELSE
    UPDATE public.shipments SET pickup_date = pdate, delivery_date = ddate WHERE id = sh.id;
  END IF;
  PERFORM private.audit(u.id, 'delivery.charge_set', 'order', o.id::text, NULL,
    jsonb_build_object('orderNo', private.order_no(o.id), 'fromPoisha', old, 'toPoisha', charge, 'suggestedPoisha', sug));
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- Step 3: staff give the order one of OUR vehicles (FR-27). Only a PAID order.
CREATE FUNCTION public.staff_assign_vehicle(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; vid bigint; sh public.shipments; pay public.payments;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  vid := private.j_int(p, 'vehicleId', 1, 9007199254740991);
  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'accepted' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  SELECT * INTO pay FROM public.payments WHERE order_id = o.id AND status = 'paid' FOR SHARE;
  IF pay.id IS NULL THEN PERFORM private.fail('PAYMENT_REQUIRED', 409, NULL); END IF;
  SELECT * INTO sh FROM public.shipments WHERE order_id = o.id FOR UPDATE;
  IF sh.id IS NULL OR sh.status <> 'scheduled' THEN PERFORM private.fail('INVALID_SHIPMENT_STATE', 409, NULL); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.vehicles WHERE id = vid AND active) THEN PERFORM private.fail('VEHICLE_NOT_FOUND', 404, NULL); END IF;
  UPDATE public.shipments SET vehicle_id = vid WHERE id = sh.id;
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- Step 4: pickup record (FR-28): real quantity of EVERY line, grade, packages, note, optional photo.
-- Less than ordered: the buyer gets the missing product value back at once (refund kind 'adjustment', product money only).
-- More than ordered is not allowed (we never charge extra, DECISIONS #46). The farmer's settlement is written here.
CREATE FUNCTION public.staff_record_pickup(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; sh public.shipments; pay public.payments; pk int; gr text; nt text; pf text; arr jsonb; el jsonb; n int;
        it record; aq numeric; actual bigint := 0; short bigint; ded bigint; seen bigint[] := '{}'; oiid bigint; expected int;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  pk  := private.j_int(p, 'packageCount', 1, 1000);
  gr  := private.j_enum(p, 'grade', ARRAY['A', 'B', 'C']);
  nt  := private.j_text(p, 'note', 1, 500, false);
  pf  := private.j_text(p, 'proofPath', 1, 300, false);
  arr := p -> 'items';
  IF arr IS NULL OR jsonb_typeof(arr) <> 'array' OR jsonb_array_length(arr) = 0 THEN PERFORM private.invalid('items', 'REQUIRED'); END IF;
  PERFORM private.proof_ok(pf);

  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'accepted' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  SELECT * INTO pay FROM public.payments WHERE order_id = o.id AND status = 'paid' FOR UPDATE;
  IF pay.id IS NULL THEN PERFORM private.fail('PAYMENT_REQUIRED', 409, NULL); END IF;
  SELECT * INTO sh FROM public.shipments WHERE order_id = o.id FOR UPDATE;
  IF sh.id IS NULL OR sh.status <> 'scheduled' THEN PERFORM private.fail('INVALID_SHIPMENT_STATE', 409, NULL); END IF;
  IF sh.ready_at IS NULL THEN PERFORM private.fail('NOT_READY_FOR_PICKUP', 409, NULL); END IF;
  IF sh.vehicle_id IS NULL THEN PERFORM private.fail('VEHICLE_REQUIRED', 409, NULL); END IF;

  -- every line of the order exactly once, never more than ordered
  SELECT count(*) INTO expected FROM public.order_items WHERE order_id = o.id;
  n := 0;
  FOR el IN SELECT * FROM jsonb_array_elements(arr) LOOP
    n := n + 1;
    IF jsonb_typeof(el) <> 'object' THEN PERFORM private.invalid('items', 'INVALID_ITEMS'); END IF;
    oiid := private.j_int(el, 'orderItemId', 1, 9007199254740991);
    IF oiid = ANY (seen) THEN PERFORM private.invalid('items', 'INVALID_ITEMS'); END IF;
    seen := seen || oiid;
    SELECT * INTO it FROM public.order_items WHERE id = oiid AND order_id = o.id;
    IF it.id IS NULL THEN PERFORM private.invalid('items', 'INVALID_ITEMS'); END IF;
    aq := private.j_dec(el, 'actualQuantity', '^[0-9]{1,9}(\.[0-9]{1,3})?$', 'INVALID_QUANTITY', true);
    IF aq > it.quantity THEN PERFORM private.invalid('actualQuantity', 'MORE_THAN_ORDERED'); END IF;
    IF it.unit IN ('piece', 'dozen', 'bundle') AND aq <> trunc(aq) THEN PERFORM private.invalid('actualQuantity', 'INVALID_QUANTITY'); END IF;
    INSERT INTO public.pickup_items (order_item_id, order_id, ordered_quantity, actual_quantity) VALUES (it.id, o.id, it.quantity, aq);
    actual := actual + private.line_total(aq, it.unit_price_poisha);
  END LOOP;
  IF n <> expected THEN PERFORM private.invalid('items', 'INVALID_ITEMS'); END IF;

  SELECT transport_deduction_poisha INTO ded FROM public.platform_settings WHERE id = 1;
  INSERT INTO public.settlements (order_id, farmer_id, ordered_value_poisha, actual_value_poisha, deduction_poisha)
    VALUES (o.id, o.farmer_id, o.subtotal_poisha, actual, ded);
  short := o.subtotal_poisha - actual;
  IF short > 0 THEN
    pay := private.do_refund(pay, short, 'Less quantity than ordered was picked up', 'adjustment', u, 'product');
  END IF;

  UPDATE public.shipments SET status = 'picked_up', picked_up_at = now(), picked_package_count = pk, grade = gr, pickup_note = nt, pickup_proof_path = pf
   WHERE id = sh.id;
  INSERT INTO public.shipment_events (shipment_id, order_id, actor_id, actor_role, from_status, to_status, note)
    VALUES (sh.id, o.id, u.id, u.role, 'scheduled', 'picked_up', nt);
  PERFORM private.audit(u.id, 'delivery.pickup_recorded', 'order', o.id::text, NULL,
    jsonb_build_object('orderNo', private.order_no(o.id), 'grade', gr, 'orderedValuePoisha', o.subtotal_poisha, 'actualValuePoisha', actual, 'shortageRefundPoisha', short));
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- Step 5: on the way / attempted / exception / delivered (FR-29). Delivered needs the recipient's name or a photo, and starts the inspection time.
CREATE FUNCTION public.staff_update_shipment(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; sh public.shipments; st text; nt text; rn text; pf text; hrs int; from_st public.shipment_status;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  st  := private.j_enum(p, 'status', ARRAY['in_transit', 'delivery_attempted', 'delivery_exception', 'delivered']);
  nt  := private.j_text(p, 'note', 1, 500, false);
  rn  := private.j_text(p, 'recipientName', 1, 100, false);
  pf  := private.j_text(p, 'proofPath', 1, 300, false);
  PERFORM private.proof_ok(pf);
  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'accepted' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  SELECT * INTO sh FROM public.shipments WHERE order_id = o.id FOR UPDATE;
  IF sh.id IS NULL OR sh.status NOT IN ('picked_up', 'in_transit', 'delivery_attempted', 'delivery_exception') THEN PERFORM private.fail('INVALID_SHIPMENT_STATE', 409, NULL); END IF;
  IF sh.status::text = st THEN PERFORM private.fail('INVALID_SHIPMENT_STATE', 409, NULL); END IF;
  IF st = 'delivered' AND rn IS NULL AND pf IS NULL THEN PERFORM private.fail('DELIVERY_PROOF_REQUIRED', 400, NULL); END IF;
  IF st = 'delivery_exception' AND nt IS NULL THEN PERFORM private.invalid('note', 'REQUIRED'); END IF;
  from_st := sh.status;
  IF st = 'delivered' THEN
    SELECT inspection_hours INTO hrs FROM public.platform_settings WHERE id = 1;
    UPDATE public.shipments SET status = 'delivered', delivered_at = now(), recipient_name = rn, delivery_proof_path = pf, delivery_note = nt,
                                inspection_deadline = now() + make_interval(hours => hrs) WHERE id = sh.id;
  ELSE
    UPDATE public.shipments SET status = st::public.shipment_status WHERE id = sh.id;
  END IF;
  INSERT INTO public.shipment_events (shipment_id, order_id, actor_id, actor_role, from_status, to_status, note)
    VALUES (sh.id, o.id, u.id, u.role, from_st, st::public.shipment_status, nt);
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- optional: our own cost of this delivery (fuel, driver). Only used to show the delivery profit to the admin.
CREATE FUNCTION public.staff_set_transport_cost(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; c bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  c   := private.j_int(p, 'costPoisha', 0, 9000000000000000);
  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  UPDATE public.shipments SET transport_cost_poisha = c WHERE order_id = o.id;
  IF NOT FOUND THEN PERFORM private.fail('INVALID_SHIPMENT_STATE', 409, NULL); END IF;
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- =====================================================================================================
-- 8. API: farmer pickup information, buyer acceptance / complaint, proof photos
-- =====================================================================================================
-- The farmer tells where and when the crop can be picked up (FR-27). ready = true also says "ready for pickup" (needs payment).
CREATE FUNCTION public.farmer_save_pickup(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; sh public.shipments; loc text; win text; pk int; pn text; rdy boolean;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['farmer']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  loc := private.j_text(p, 'location', 3, 300, true);
  win := private.j_text(p, 'window', 2, 100, true);
  pk  := private.j_int(p, 'packageCount', 1, 1000);
  pn  := private.j_text(p, 'packagingNote', 1, 300, false);
  rdy := coalesce(private.j_bool(p, 'ready'), false);
  SELECT * INTO o FROM public.orders WHERE id = oid AND farmer_id = u.id FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'accepted' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  SELECT * INTO sh FROM public.shipments WHERE order_id = o.id FOR UPDATE;
  IF sh.id IS NULL OR sh.status <> 'scheduled' THEN PERFORM private.fail('INVALID_SHIPMENT_STATE', 409, NULL); END IF;
  IF rdy THEN
    IF NOT EXISTS (SELECT 1 FROM public.payments WHERE order_id = o.id AND status = 'paid') THEN PERFORM private.fail('PAYMENT_REQUIRED', 409, NULL); END IF;
  END IF;
  IF sh.ready_at IS NOT NULL AND sh.vehicle_id IS NOT NULL THEN
    -- after "ready" and a vehicle, only the note can still change (staff plan around the other details)
    UPDATE public.shipments SET packaging_note = pn WHERE id = sh.id;
  ELSE
    UPDATE public.shipments SET pickup_location = loc, pickup_window = win, package_count = pk, packaging_note = pn,
                                ready_at = CASE WHEN rdy AND ready_at IS NULL THEN now() ELSE ready_at END WHERE id = sh.id;
  END IF;
  RETURN jsonb_build_object('order', private.order_detail(o, u, false));
END $$;

-- The buyer accepts the delivery (FR-30). Allowed only after delivery and when there is no complaint.
CREATE FUNCTION public.buyer_accept_delivery(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  SELECT * INTO o FROM public.orders WHERE id = oid AND buyer_id = u.id FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'accepted' OR NOT EXISTS (SELECT 1 FROM public.shipments s WHERE s.order_id = o.id AND s.status = 'delivered') THEN
    PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL);
  END IF;
  IF EXISTS (SELECT 1 FROM public.complaints c WHERE c.order_id = o.id) THEN PERFORM private.fail('COMPLAINT_EXISTS', 409, NULL); END IF;
  o := private.complete_order(o, u, 'buyer', NULL);
  RETURN jsonb_build_object('order', private.order_detail(o, u, false));
END $$;

-- The buyer reports a problem within the inspection time (FR-30). It stops the automatic acceptance and the payout until an admin decides.
CREATE FUNCTION public.buyer_report_problem(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; kd text; dt text; pf text; sh public.shipments;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  kd  := private.j_enum(p, 'kind', ARRAY['missing_quantity', 'wrong_crop', 'damaged', 'spoiled', 'not_as_described']);
  dt  := private.j_text(p, 'details', 5, 1000, true);
  pf  := private.j_text(p, 'photoPath', 1, 300, false);
  PERFORM private.proof_ok(pf);
  SELECT * INTO o FROM public.orders WHERE id = oid AND buyer_id = u.id FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'accepted' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  SELECT * INTO sh FROM public.shipments WHERE order_id = o.id;
  IF sh.id IS NULL OR sh.status <> 'delivered' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  IF now() > sh.inspection_deadline THEN PERFORM private.fail('INSPECTION_CLOSED', 409, NULL); END IF;
  IF EXISTS (SELECT 1 FROM public.complaints c WHERE c.order_id = o.id) THEN PERFORM private.fail('COMPLAINT_EXISTS', 409, NULL); END IF;
  INSERT INTO public.complaints (order_id, buyer_id, kind, details, photo_path) VALUES (o.id, u.id, kd, dt, pf);
  RETURN jsonb_build_object('order', private.order_detail(o, u, false));
END $$;

-- Admin decides a complaint (FR-30): refund (full = all remaining product money, or a part) or reject. Reason required, audited.
-- Either way the order is then accepted (accepted_via = resolution) and the farmer's payout is created from what is left.
CREATE FUNCTION public.admin_resolve_complaint(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; cm public.complaints; cid bigint; res text; amt bigint; why text; pay public.payments; oid bigint; rem bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  cid := private.j_int(p, 'complaintId', 1, 9007199254740991);
  res := private.j_enum(p, 'resolution', ARRAY['refund', 'rejected']);
  amt := private.j_int(p, 'amountPoisha', 1, 9000000000000000, false);
  why := private.j_text(p, 'reason', 3, 500, true);
  SELECT order_id INTO oid FROM public.complaints WHERE id = cid;
  IF oid IS NULL THEN PERFORM private.fail('COMPLAINT_NOT_FOUND', 404, NULL); END IF;
  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  SELECT * INTO cm FROM public.complaints WHERE id = cid FOR UPDATE;
  IF cm.status <> 'open' OR o.status <> 'accepted' THEN PERFORM private.fail('INVALID_COMPLAINT_STATE', 409, NULL); END IF;
  IF res = 'refund' THEN
    SELECT * INTO pay FROM public.payments WHERE order_id = o.id AND status = 'paid' FOR UPDATE;
    IF pay.id IS NULL THEN PERFORM private.fail('INVALID_PAYMENT_STATE', 409, NULL); END IF;
    rem := pay.product_poisha - pay.refunded_product_poisha;
    IF amt IS NULL THEN amt := rem; END IF;
    IF amt < 1 OR amt > rem THEN PERFORM private.fail('REFUND_EXCEEDS_PAID', 409, NULL); END IF;
    pay := private.do_refund(pay, amt, why, 'complaint', u, 'product');
  ELSE
    amt := NULL;
  END IF;
  UPDATE public.complaints SET status = 'resolved', resolution = res, refund_poisha = amt, resolution_reason = why, resolved_by = u.id, resolved_at = now() WHERE id = cm.id;
  o := private.complete_order(o, u, 'resolution', why);
  PERFORM private.audit(u.id, 'complaint.resolved', 'complaint', cm.id::text, why,
    jsonb_build_object('orderNo', private.order_no(o.id), 'resolution', res, 'refundPoisha', amt));
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- Where is the proof photo of this order? Returns the object path ONLY to the people allowed to see it; the page then asks Storage for a
-- signed link that lives 60 seconds. kind = pickup | delivery | complaint.
CREATE FUNCTION public.get_proof_path(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; oid bigint; kd text; o public.orders; path text;
BEGIN
  u := private.cur_user(true);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  kd  := private.j_enum(p, 'kind', ARRAY['pickup', 'delivery', 'complaint']);
  SELECT * INTO o FROM public.orders WHERE id = oid;
  IF o.id IS NULL OR NOT (u.role IN ('admin', 'operator') OR u.id IN (o.buyer_id, o.farmer_id)) THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF kd = 'complaint' AND NOT (u.id = o.buyer_id OR u.role IN ('admin', 'operator')) THEN PERFORM private.fail('FILE_NOT_FOUND', 404, NULL); END IF;
  IF kd = 'pickup'    THEN SELECT s.pickup_proof_path   INTO path FROM public.shipments s WHERE s.order_id = o.id; END IF;
  IF kd = 'delivery'  THEN SELECT s.delivery_proof_path INTO path FROM public.shipments s WHERE s.order_id = o.id; END IF;
  IF kd = 'complaint' THEN SELECT c.photo_path          INTO path FROM public.complaints c WHERE c.order_id = o.id; END IF;
  IF path IS NULL THEN PERFORM private.fail('FILE_NOT_FOUND', 404, NULL); END IF;
  RETURN jsonb_build_object('path', path);
END $$;

-- =====================================================================================================
-- 9. API: farmer payout details, settlement, payouts, income (FR-31, FR-32)
-- =====================================================================================================
CREATE FUNCTION private.payout_details_json(pd public.payout_details) RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN pd.farmer_id IS NULL THEN NULL ELSE jsonb_build_object(
    'method', pd.method, 'accountName', pd.account_name, 'last4', pd.account_last4, 'bankName', pd.bank_name, 'branchName', pd.branch_name,
    'verified', pd.verified, 'verifiedAt', pd.verified_at, 'updatedAt', pd.updated_at) END
$$;

CREATE FUNCTION public.farmer_get_payout_details() RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; pd public.payout_details;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['farmer']::public.user_role[]);
  SELECT * INTO pd FROM public.payout_details WHERE farmer_id = u.id;
  RETURN jsonb_build_object('details', private.payout_details_json(pd));
END $$;

-- The farmer saves where to be paid. bKash / Nagad need a mobile number, bank needs bank name + account number.
-- Changing anything makes the details "not verified" again; saving the very same details keeps the verification.
CREATE FUNCTION public.farmer_save_payout_details(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; m text; nm text; num text; bn text; br text; pd public.payout_details; same boolean := false;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['farmer']::public.user_role[]);
  m   := private.j_enum(p, 'method', ARRAY['bkash', 'nagad', 'bank']);
  nm  := private.j_text(p, 'accountName', 2, 100, true);
  num := regexp_replace(private.to_english_digits(coalesce(p ->> 'accountNumber', '')), '[\s-]', '', 'g');
  bn  := private.j_text(p, 'bankName', 2, 100, false);
  br  := private.j_text(p, 'branchName', 2, 100, false);
  IF m = 'bank' THEN
    IF bn IS NULL THEN PERFORM private.invalid('bankName', 'REQUIRED'); END IF;
    IF num !~ '^[0-9]{6,20}$' THEN PERFORM private.invalid('accountNumber', 'INVALID_ACCOUNT_NUMBER'); END IF;
  ELSE
    bn := NULL; br := NULL;
    IF num !~ '^01[3-9][0-9]{8}$' THEN PERFORM private.invalid('accountNumber', 'INVALID_ACCOUNT_NUMBER'); END IF;
  END IF;
  SELECT * INTO pd FROM public.payout_details WHERE farmer_id = u.id FOR UPDATE;
  IF pd.farmer_id IS NOT NULL THEN
    same := pd.method::text = m AND pd.account_name = nm AND pd.bank_name IS NOT DISTINCT FROM bn AND pd.branch_name IS NOT DISTINCT FROM br
            AND private.card_decrypt(pd.account_number_enc) = num;
  END IF;
  IF same THEN
    RETURN jsonb_build_object('details', private.payout_details_json(pd));
  END IF;
  INSERT INTO public.payout_details (farmer_id, method, account_name, account_number_enc, account_last4, bank_name, branch_name)
    VALUES (u.id, m::public.payout_method, nm, private.card_encrypt(num), right(num, 4), bn, br)
  ON CONFLICT (farmer_id) DO UPDATE SET method = excluded.method, account_name = excluded.account_name, account_number_enc = excluded.account_number_enc,
        account_last4 = excluded.account_last4, bank_name = excluded.bank_name, branch_name = excluded.branch_name,
        verified = false, verified_by = NULL, verified_at = NULL, updated_at = now()
  RETURNING * INTO pd;
  RETURN jsonb_build_object('details', private.payout_details_json(pd));
END $$;

-- The farmer's settlement: one row per paid order (what he sold, commission, deductions, refunds, net) and the payout status; plus the totals.
CREATE FUNCTION public.list_my_payouts() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; pd public.payout_details; rows jsonb; tot jsonb;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['farmer']::public.user_role[]);
  PERFORM private.settle_due();
  SELECT * INTO pd FROM public.payout_details WHERE farmer_id = u.id;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'orderId', o.id, 'orderNo', private.order_no(o.id), 'orderStatus', o.status, 'createdAt', o.created_at,
      'orderedValuePoisha', pay.product_poisha,
      'actualValuePoisha', (SELECT s.actual_value_poisha FROM public.settlements s WHERE s.order_id = o.id),
      'refundedProductPoisha', pay.refunded_product_poisha,
      'commissionBps', pay.commission_bps, 'commissionPoisha', private.commission_now(pay), 'deductionPoisha', private.deduction_of(pay),
      'netPoisha', private.farmer_owed(pay),
      'payout', (SELECT jsonb_build_object('id', po.id, 'status', po.status, 'amountPoisha', po.amount_poisha, 'paidAt', po.paid_at, 'reference', po.reference)
                   FROM public.payouts po WHERE po.order_id = o.id AND po.status <> 'reversed')) ORDER BY o.id DESC), '[]') INTO rows
  FROM (SELECT * FROM public.orders WHERE farmer_id = u.id AND status IN ('accepted', 'completed') ORDER BY id DESC LIMIT 100) o
  JOIN public.payments pay ON pay.order_id = o.id AND pay.status IN ('paid', 'refunded');
  SELECT jsonb_build_object(
      'pendingPoisha',        coalesce((SELECT sum(po.amount_poisha) FROM public.payouts po WHERE po.farmer_id = u.id AND po.status IN ('pending', 'processing', 'failed')), 0),
      'paidPoisha',           coalesce((SELECT sum(po.amount_poisha) FROM public.payouts po WHERE po.farmer_id = u.id AND po.status = 'paid'), 0),
      'notYetPayablePoisha',  coalesce((SELECT sum(private.farmer_owed(pay)) FROM public.orders o JOIN public.payments pay ON pay.order_id = o.id AND pay.status IN ('paid', 'refunded')
                                         WHERE o.farmer_id = u.id AND o.status = 'accepted'), 0)) INTO tot;
  RETURN jsonb_build_object('details', private.payout_details_json(pd), 'rows', rows, 'totals', tot);
END $$;

-- ---------- admin: verify / reveal the payout details ----------
CREATE FUNCTION public.admin_get_payout_details(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; fid bigint; pd public.payout_details;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  fid := private.j_int(p, 'farmerId', 1, 9007199254740991);
  SELECT * INTO pd FROM public.payout_details WHERE farmer_id = fid;
  IF pd.farmer_id IS NULL THEN PERFORM private.fail('PAYOUT_DETAILS_NOT_FOUND', 404, NULL); END IF;
  RETURN jsonb_build_object('details', private.payout_details_json(pd));
END $$;

CREATE FUNCTION public.admin_verify_payout_details(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; fid bigint; v boolean; pd public.payout_details;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  fid := private.j_int(p, 'farmerId', 1, 9007199254740991);
  v   := coalesce(private.j_bool(p, 'verified'), true);
  SELECT * INTO pd FROM public.payout_details WHERE farmer_id = fid FOR UPDATE;
  IF pd.farmer_id IS NULL THEN PERFORM private.fail('PAYOUT_DETAILS_NOT_FOUND', 404, NULL); END IF;
  UPDATE public.payout_details SET verified = v, verified_by = CASE WHEN v THEN u.id END, verified_at = CASE WHEN v THEN now() END
   WHERE farmer_id = fid RETURNING * INTO pd;
  PERFORM private.audit(u.id, CASE WHEN v THEN 'payout_details.verified' ELSE 'payout_details.unverified' END, 'farmer', fid::text, NULL, jsonb_build_object('method', pd.method, 'last4', pd.account_last4));
  RETURN jsonb_build_object('details', private.payout_details_json(pd));
END $$;

-- The full number is shown only after this button, and every press is audited (same rule as the farmer card number).
CREATE FUNCTION public.admin_reveal_payout_number(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; fid bigint; pd public.payout_details;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  fid := private.j_int(p, 'farmerId', 1, 9007199254740991);
  SELECT * INTO pd FROM public.payout_details WHERE farmer_id = fid;
  IF pd.farmer_id IS NULL THEN PERFORM private.fail('PAYOUT_DETAILS_NOT_FOUND', 404, NULL); END IF;
  PERFORM private.audit(u.id, 'payout_details.revealed', 'farmer', fid::text, NULL, jsonb_build_object('method', pd.method, 'last4', pd.account_last4));
  RETURN jsonb_build_object('accountNumber', private.card_decrypt(pd.account_number_enc));
END $$;

-- ---------- admin: payout queue ----------
CREATE FUNCTION private.payout_card(po public.payouts) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'id', po.id, 'orderId', po.order_id, 'orderNo', private.order_no(po.order_id), 'farmerId', po.farmer_id,
    'farmerName', (SELECT fp.full_name FROM public.farmer_profiles fp WHERE fp.user_id = po.farmer_id),
    'amountPoisha', po.amount_poisha, 'status', po.status, 'reference', po.reference, 'paidAt', po.paid_at, 'createdAt', po.created_at,
    'detailsStatus', CASE WHEN pd.farmer_id IS NULL THEN 'missing' WHEN pd.verified THEN 'verified' ELSE 'unverified' END,
    'method', pd.method, 'last4', pd.account_last4)
  FROM (SELECT 1) x LEFT JOIN public.payout_details pd ON pd.farmer_id = po.farmer_id
$$;

CREATE FUNCTION public.admin_list_payouts(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; st text; q text; pat text; qid bigint; before_id bigint; lim int; rows jsonb; counts jsonb; totals jsonb; more boolean; ids bigint[];
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  st := private.j_enum(p, 'status', ARRAY['pending', 'processing', 'paid', 'failed', 'reversed'], false);
  q := private.j_text(p, 'q', 1, 80, false);
  before_id := private.j_int(p, 'beforeId', 1, 9007199254740991, false);
  lim := coalesce(private.j_int(p, 'limit', 1, 100, false), 50);
  PERFORM private.settle_due();
  IF q IS NOT NULL THEN
    pat := private.like_pattern(q);
    IF q ~* '^(hx-?)?[0-9]{1,15}$' THEN qid := regexp_replace(q, '[^0-9]', '', 'g')::bigint; END IF;
  END IF;
  SELECT array_agg(t.id ORDER BY t.id DESC) INTO ids FROM (
    SELECT po.id FROM public.payouts po
    JOIN public.farmer_profiles fp ON fp.user_id = po.farmer_id
    WHERE (st IS NULL OR po.status = st::public.payout_status)
      AND (before_id IS NULL OR po.id < before_id)
      AND (q IS NULL OR po.id = qid OR po.order_id = qid OR po.reference ILIKE pat OR fp.full_name ILIKE pat)
    ORDER BY po.id DESC LIMIT lim + 1) t;
  more := coalesce(array_length(ids, 1), 0) > lim;
  IF more THEN ids := ids[1:lim]; END IF;
  SELECT coalesce(jsonb_agg(private.payout_card(x) ORDER BY x.id DESC), '[]') INTO rows FROM public.payouts x WHERE x.id = ANY (coalesce(ids, '{}'));
  SELECT coalesce(jsonb_object_agg(status, n), '{}') INTO counts FROM (SELECT status, count(*) AS n FROM public.payouts GROUP BY status) c;
  SELECT jsonb_build_object(
      'toPayPoisha', coalesce(sum(amount_poisha) FILTER (WHERE status IN ('pending', 'processing', 'failed')), 0),
      'paidPoisha',  coalesce(sum(amount_poisha) FILTER (WHERE status = 'paid'), 0)) INTO totals FROM public.payouts;
  RETURN jsonb_build_object('payouts', rows, 'hasMore', more, 'counts', counts, 'totals', totals);
END $$;

CREATE FUNCTION public.admin_get_payout(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; po public.payouts; pid bigint; pay public.payments; pd public.payout_details; st public.settlements; evs jsonb;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  pid := private.j_int(p, 'payoutId', 1, 9007199254740991);
  PERFORM private.settle_due();
  SELECT * INTO po FROM public.payouts WHERE id = pid;
  IF po.id IS NULL THEN PERFORM private.fail('PAYOUT_NOT_FOUND', 404, NULL); END IF;
  SELECT * INTO pay FROM public.payments WHERE order_id = po.order_id AND status IN ('paid', 'refunded');
  SELECT * INTO pd FROM public.payout_details WHERE farmer_id = po.farmer_id;
  SELECT * INTO st FROM public.settlements WHERE order_id = po.order_id;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'fromStatus', e.from_status, 'toStatus', e.to_status, 'reference', e.reference, 'reason', e.reason,
           'createdAt', e.created_at, 'actorName', (SELECT x.full_name FROM public.users x WHERE x.id = e.actor_id)) ORDER BY e.id), '[]') INTO evs
    FROM public.payout_events e WHERE e.payout_id = po.id;
  RETURN jsonb_build_object('payout', private.payout_card(po) || jsonb_build_object(
    'details', private.payout_details_json(pd),
    'orderedValuePoisha', pay.product_poisha, 'actualValuePoisha', st.actual_value_poisha, 'refundedProductPoisha', pay.refunded_product_poisha,
    'commissionBps', pay.commission_bps, 'commissionPoisha', private.commission_now(pay), 'deductionPoisha', private.deduction_of(pay),
    'netPoisha', private.farmer_owed(pay), 'events', evs));
END $$;

-- Record what happened outside the system (FR-32). processing | paid (needs the provider's reference) | failed (reason) | reversed (reason).
-- Allowed steps: pending/failed -> processing, pending/processing/failed -> paid, processing -> failed, paid -> reversed.
-- processing / paid need VERIFIED payout details. The amount is re-calculated under the locks; after "processing" a refund is refused.
-- Reversing a paid payout makes a fresh pending payout for what is still owed.
CREATE FUNCTION public.admin_payout_action(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; pid bigint; act text; ref text; why text; oid bigint; o public.orders; pay public.payments; po public.payouts; pd public.payout_details; net bigint; ok boolean; prev public.payout_status;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  pid := private.j_int(p, 'payoutId', 1, 9007199254740991);
  act := private.j_enum(p, 'action', ARRAY['processing', 'paid', 'failed', 'reversed']);
  ref := private.j_text(p, 'reference', 3, 60, false);
  why := private.j_text(p, 'reason', 3, 300, false);
  IF act = 'paid' AND ref IS NULL THEN PERFORM private.invalid('reference', 'REQUIRED'); END IF;
  IF act IN ('failed', 'reversed') AND why IS NULL THEN PERFORM private.invalid('reason', 'REQUIRED'); END IF;
  SELECT order_id INTO oid FROM public.payouts WHERE id = pid;
  IF oid IS NULL THEN PERFORM private.fail('PAYOUT_NOT_FOUND', 404, NULL); END IF;
  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  SELECT * INTO pay FROM public.payments WHERE order_id = oid AND status IN ('paid', 'refunded') FOR UPDATE;
  SELECT * INTO po FROM public.payouts WHERE id = pid FOR UPDATE;
  prev := po.status;
  ok := CASE act WHEN 'processing' THEN po.status IN ('pending', 'failed')
                 WHEN 'paid'       THEN po.status IN ('pending', 'processing', 'failed')
                 WHEN 'failed'     THEN po.status = 'processing'
                 WHEN 'reversed'   THEN po.status = 'paid' END;
  IF NOT ok THEN PERFORM private.fail('INVALID_PAYOUT_STATE', 409, NULL); END IF;

  IF act IN ('processing', 'paid') THEN
    SELECT * INTO pd FROM public.payout_details WHERE farmer_id = po.farmer_id;
    IF pd.farmer_id IS NULL OR NOT pd.verified THEN PERFORM private.fail('PAYOUT_DETAILS_NOT_VERIFIED', 409, NULL); END IF;
    net := private.farmer_owed(pay);
    IF net <= 0 THEN PERFORM private.fail('NOTHING_TO_PAY', 409, NULL); END IF;
    IF net <> po.amount_poisha THEN UPDATE public.payouts SET amount_poisha = net WHERE id = po.id; END IF;
  END IF;

  IF act = 'paid' THEN
    UPDATE public.payouts SET status = 'paid', reference = ref, paid_at = now(), recorded_by = u.id WHERE id = po.id RETURNING * INTO po;
  ELSIF act = 'processing' THEN
    UPDATE public.payouts SET status = 'processing', recorded_by = u.id WHERE id = po.id RETURNING * INTO po;
  ELSE
    UPDATE public.payouts SET status = act::public.payout_status, recorded_by = u.id WHERE id = po.id RETURNING * INTO po;
  END IF;
  INSERT INTO public.payout_events (payout_id, actor_id, from_status, to_status, reference, reason)
    VALUES (po.id, u.id, prev, act::public.payout_status, ref, why);
  PERFORM private.audit(u.id, 'payout.' || act, 'payout', po.id::text, why,
    jsonb_build_object('orderNo', private.order_no(oid), 'amountPoisha', po.amount_poisha, 'reference', ref));
  IF act = 'reversed' THEN PERFORM private.make_payout(oid); END IF;
  RETURN jsonb_build_object('payout', private.payout_card(po));
END $$;

-- ---------- admin: where HarvestX money comes from ----------
-- Income = commission on what the farmer sold + the flat transport deduction + the delivery charge kept.
-- Always:  collected - refunded = owed to farmers + HarvestX income   (and owed = paid out + still to pay).
CREATE FUNCTION public.admin_income() RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; r record; paid bigint; res jsonb;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  SELECT coalesce(sum(s.amount_poisha), 0) AS collected, coalesce(sum(s.refunded_poisha), 0) AS refunded, coalesce(sum(s.comm), 0) AS comm,
         coalesce(sum(s.ded), 0) AS ded, coalesce(sum(s.dkept), 0) AS dkept, coalesce(sum(s.owed), 0) AS owed, coalesce(sum(s.tcost), 0) AS tcost INTO r
    FROM (SELECT x.amount_poisha, x.refunded_poisha, private.commission_now(x) AS comm, private.deduction_of(x) AS ded,
                 x.platform_fee_poisha + x.delivery_charge_poisha - x.refunded_delivery_poisha AS dkept, private.farmer_owed(x) AS owed,
                 (SELECT coalesce(sum(sh.transport_cost_poisha), 0) FROM public.shipments sh WHERE sh.order_id = x.order_id) AS tcost
            FROM public.payments x WHERE x.status IN ('paid', 'refunded')) s;
  SELECT coalesce(sum(amount_poisha), 0) INTO paid FROM public.payouts WHERE status = 'paid';
  RETURN jsonb_build_object('income', jsonb_build_object(
    'collectedPoisha', r.collected, 'refundedPoisha', r.refunded,
    'commissionPoisha', r.comm, 'deductionPoisha', r.ded, 'deliveryIncomePoisha', r.dkept,
    'totalIncomePoisha', r.comm + r.ded + r.dkept,
    'owedToFarmersPoisha', r.owed, 'paidToFarmersPoisha', paid, 'stillToPayPoisha', r.owed - paid,
    'transportCostPoisha', r.tcost, 'deliveryProfitPoisha', r.dkept - r.tcost));
END $$;

-- =====================================================================================================
-- 10. Who may call what (logged-in only; the role is checked inside each function)
-- =====================================================================================================
SELECT private.grant_api('public.admin_list_routes()'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_save_route(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_set_delivery_settings(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.staff_list_vehicles()'::regprocedure, 'authenticated');
SELECT private.grant_api('public.staff_save_vehicle(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.staff_get_order(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.staff_list_deliveries(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.staff_set_delivery(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.staff_assign_vehicle(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.staff_record_pickup(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.staff_update_shipment(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.staff_set_transport_cost(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.farmer_save_pickup(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.buyer_accept_delivery(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.buyer_report_problem(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_resolve_complaint(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.get_proof_path(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.farmer_get_payout_details()'::regprocedure, 'authenticated');
SELECT private.grant_api('public.farmer_save_payout_details(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.list_my_payouts()'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_get_payout_details(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_verify_payout_details(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_reveal_payout_number(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_list_payouts(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_get_payout(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_payout_action(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_income()'::regprocedure, 'authenticated');
