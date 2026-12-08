-- 017: small changes asked by the owner after looking at the live pages (8 Dec 2026). DECISIONS #51-#55.
--   1. Market prices: an old price stays visible for 2 days after its valid-until date, marked as old (FR-34 changed, #51).
--   2. Vehicles: driver name + driver phone, shown to staff only (#52).
--   3. Orders: the buyer chooses slow delivery (3 days) or fast delivery (1 day) (#53).
--   4. Staff can mark an order "ready for pickup" for the farmer, so admin can move the delivery forward (#54).
--   5. The order page shows the HarvestX commission to the buyer too (#55).
-- Tables stay closed (RLS on, no policies). All access is through the functions below.

-- ---------- 1. market prices: 2 days of "old price" ----------
-- A price whose valid-until date passed is still returned for 2 more days (stale = true, daysOld = days since it expired).
-- After that it disappears and the page says "No recent price information" again. A price an admin expired BY HAND is never shown.
CREATE OR REPLACE FUNCTION public.retail_prices(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  did int := private.j_int(p, 'districtId', 1, 32767, false);
  cid int := private.j_int(p, 'cropId', 1, 2147483647, false);
  k text := private.j_enum(p, 'kind', ARRAY['retail', 'farm_gate'], false, 'retail');
  today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  grace int := 2;                                      -- days an expired price may still be shown (owner's decision)
BEGIN
  -- the newest observation for every crop + market that is current or at most `grace` days past its valid-until date
  RETURN jsonb_build_object('prices', coalesce((
    SELECT jsonb_agg(private.price_json(t.rp) || jsonb_build_object('stale', (t.rp).valid_until < today, 'daysOld', greatest(today - (t.rp).valid_until, 0))
                     ORDER BY t.crop_name, t.market_name) FROM (
      SELECT DISTINCT ON (rp.crop_id, rp.market_id) rp, c.name_en AS crop_name, m.name_en AS market_name
      FROM public.retail_prices rp JOIN public.crops c ON c.id = rp.crop_id JOIN public.markets m ON m.id = rp.market_id
      WHERE rp.kind = k::public.price_kind AND rp.expired_at IS NULL AND rp.valid_until >= today - grace AND m.is_active
        AND (did IS NULL OR m.district_id = did) AND (cid IS NULL OR rp.crop_id = cid)
      ORDER BY rp.crop_id, rp.market_id, rp.observed_on DESC, rp.id DESC) t), '[]'));
END $$;

-- ---------- 2. vehicles: driver name and phone ----------
-- Nullable in the table because the first vehicle was saved without them; the save function now requires both.
ALTER TABLE public.vehicles ADD COLUMN driver_name  TEXT;
ALTER TABLE public.vehicles ADD COLUMN driver_phone TEXT;
ALTER TABLE public.vehicles ADD CONSTRAINT vehicle_driver_text
  CHECK (length(coalesce(driver_name, '')) <= 80 AND (driver_phone IS NULL OR driver_phone ~ '^01[3-9][0-9]{8}$'));

-- ---------- 3. orders: delivery speed chosen by the buyer ----------
ALTER TABLE public.orders ADD COLUMN delivery_speed TEXT NOT NULL DEFAULT 'slow';
ALTER TABLE public.orders ADD CONSTRAINT order_delivery_speed CHECK (delivery_speed IN ('slow', 'fast'));

-- ---- changed functions (copied from 016, only the marked lines differ) ----

CREATE OR REPLACE FUNCTION private.shipment_json(sh public.shipments, viewer public.users) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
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
                                                                          'driverName', CASE WHEN staff THEN v.driver_name END, 'driverPhone', CASE WHEN staff THEN v.driver_phone END,
                                                                          'type', v.vehicle_type, 'plate', v.plate) END,
    'pickupLocation', sh.pickup_location, 'pickupWindow', sh.pickup_window, 'packageCount', sh.package_count, 'packagingNote', sh.packaging_note, 'readyAt', sh.ready_at,
    'pickedUpAt', sh.picked_up_at, 'pickedPackageCount', sh.picked_package_count, 'grade', sh.grade, 'pickupNote', sh.pickup_note,
    'hasPickupProof', sh.pickup_proof_path IS NOT NULL,
    'deliveredAt', sh.delivered_at, 'recipientName', sh.recipient_name, 'deliveryNote', sh.delivery_note,
    'hasDeliveryProof', sh.delivery_proof_path IS NOT NULL, 'inspectionDeadline', sh.inspection_deadline,
    'transportCostPoisha', CASE WHEN staff THEN sh.transport_cost_poisha END,
    'items', its, 'events', evs);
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
    'deliveryDate', sh.delivery_date, 'deliverySpeed', o.delivery_speed,
    'unseen', CASE WHEN viewer.id = o.buyer_id THEN o.status <> o.buyer_seen_status ELSE false END,
    'needsAction', viewer.id = o.farmer_id AND (o.status = 'placed'
                     OR (o.status = 'accepted' AND sh.status = 'scheduled' AND pay.status = 'paid' AND sh.ready_at IS NULL)));
END $$;

CREATE OR REPLACE FUNCTION private.order_detail(o public.orders, viewer public.users, names boolean) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE items jsonb; events jsonb; d public.districts; up public.upazilas; pay public.payments; fm jsonb := NULL; bps int; comm bigint;
        sh public.shipments; cm public.complaints; po public.payouts; payout_json jsonb := NULL;
        staff boolean := viewer.role IN ('admin', 'operator'); adm boolean := viewer.role = 'admin';
        is_buyer boolean := viewer.id = o.buyer_id; is_farmer boolean := viewer.id = o.farmer_id; scheduled boolean; paid boolean; cmm jsonb;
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
  -- the commission HarvestX keeps from the product money (DECISIONS #42). Shown to the buyer too. It is taken from the farmer's share, the buyer pays nothing extra.
  IF pay.id IS NOT NULL AND pay.status <> 'failed' THEN
    cmm := jsonb_build_object('bps', pay.commission_bps, 'poisha', private.commission_now(pay), 'estimate', false);
  ELSE
    SELECT commission_bps INTO bps FROM public.platform_settings WHERE id = 1;
    cmm := jsonb_build_object('bps', bps, 'poisha', round(o.subtotal_poisha::numeric * bps / 10000)::bigint, 'estimate', true);
  END IF;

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
    'items', items, 'events', events, 'commission', cmm, 'deliverySpeed', o.delivery_speed,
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
    'canStaffReady',    staff AND o.status = 'accepted' AND scheduled AND paid AND sh.ready_at IS NULL,
    'canStaffAssign',   staff AND o.status = 'accepted' AND scheduled AND paid,
    'canStaffPickup',   staff AND o.status = 'accepted' AND scheduled AND paid AND sh.ready_at IS NOT NULL AND sh.vehicle_id IS NOT NULL,
    'canStaffUpdate',   staff AND o.status = 'accepted' AND coalesce(sh.status IN ('picked_up', 'in_transit', 'delivery_attempted', 'delivery_exception'), false),
    'canFarmerPickup',  is_farmer AND o.status = 'accepted' AND scheduled,
    'canFarmerReady',   is_farmer AND o.status = 'accepted' AND scheduled AND paid AND sh.ready_at IS NULL,
    'canBuyerAccept',   is_buyer AND o.status = 'accepted' AND coalesce(sh.status = 'delivered', false) AND cm.id IS NULL,
    'canBuyerReport',   is_buyer AND o.status = 'accepted' AND coalesce(sh.status = 'delivered', false) AND cm.id IS NULL AND coalesce(now() <= sh.inspection_deadline, false),
    'canResolve',       adm AND coalesce(cm.status = 'open', false));
END $$;

CREATE OR REPLACE FUNCTION public.place_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; aid bigint; a public.addresses; note text; probs jsonb; spd text; n int; fr record; it record; oid bigint; sub bigint; made jsonb := '[]';
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  PERFORM private.need_active(u);
  aid := private.j_int(p, 'addressId', 1, 9007199254740991);
  note := private.j_text(p, 'note', 1, 500, false);
  spd := private.j_enum(p, 'deliverySpeed', ARRAY['slow', 'fast'], false, 'slow');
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
    INSERT INTO public.orders (buyer_id, farmer_id, subtotal_poisha, delivery_label, delivery_line, delivery_district_id, delivery_upazila_id, buyer_note, delivery_speed)
    VALUES (u.id, fr.farmer_id, sub, a.label, a.address_line, a.district_id, a.upazila_id, note, spd) RETURNING id INTO oid;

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


-- ---------- 2. vehicles API (driver name + phone, staff only) ----------
CREATE OR REPLACE FUNCTION public.staff_list_vehicles() RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; rows jsonb;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', v.id, 'name', v.name, 'vehicleType', v.vehicle_type, 'plate', v.plate, 'active', v.active,
                                               'driverName', v.driver_name, 'driverPhone', v.driver_phone) ORDER BY v.active DESC, v.id), '[]') INTO rows
  FROM public.vehicles v;
  RETURN jsonb_build_object('vehicles', rows);
END $$;

CREATE OR REPLACE FUNCTION public.staff_save_vehicle(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; vid bigint; nm text; ty text; pl text; act boolean; dn text; dp text;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  vid := private.j_int(p, 'vehicleId', 1, 9007199254740991, false);
  nm  := private.j_text(p, 'name', 2, 80, true);
  ty  := private.j_text(p, 'vehicleType', 2, 40, true);
  pl  := upper(private.j_text(p, 'plate', 2, 30, true));
  dn  := private.j_text(p, 'driverName', 2, 80, true);
  dp  := private.j_mobile(p, 'driverPhone', true);
  act := coalesce(private.j_bool(p, 'active'), true);
  BEGIN
    IF vid IS NULL THEN
      INSERT INTO public.vehicles (name, vehicle_type, plate, active, driver_name, driver_phone) VALUES (nm, ty, pl, act, dn, dp);
    ELSE
      UPDATE public.vehicles SET name = nm, vehicle_type = ty, plate = pl, active = act, driver_name = dn, driver_phone = dp WHERE id = vid;
      IF NOT FOUND THEN PERFORM private.fail('VEHICLE_NOT_FOUND', 404, NULL); END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    PERFORM private.invalid('plate', 'ALREADY_EXISTS');
  END;
  RETURN public.staff_list_vehicles();
END $$;

-- ---------- 4. staff mark "ready for pickup" ----------
-- Normally the farmer says "ready". When the farmer has not (or cannot), admin / operator can do it, so the delivery does not get stuck.
-- Same rules as the farmer's step: the order is accepted, PAID, and the shipment is still "scheduled". The audit log says who did it.
CREATE FUNCTION public.staff_mark_ready(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; sh public.shipments;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_staff(u);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'accepted' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.payments WHERE order_id = o.id AND status = 'paid') THEN PERFORM private.fail('PAYMENT_REQUIRED', 409, NULL); END IF;
  SELECT * INTO sh FROM public.shipments WHERE order_id = o.id FOR UPDATE;
  IF sh.id IS NULL OR sh.status <> 'scheduled' THEN PERFORM private.fail('INVALID_SHIPMENT_STATE', 409, NULL); END IF;
  IF sh.ready_at IS NOT NULL THEN PERFORM private.fail('INVALID_SHIPMENT_STATE', 409, NULL); END IF;   -- already ready
  UPDATE public.shipments SET ready_at = now() WHERE id = sh.id;
  INSERT INTO public.shipment_events (shipment_id, order_id, actor_id, actor_role, from_status, to_status, note)
    VALUES (sh.id, o.id, u.id, u.role, sh.status, sh.status, 'READY_BY_STAFF');
  PERFORM private.audit(u.id, 'shipment.marked_ready', 'order', o.id::text, NULL, jsonb_build_object('by', u.role));
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

SELECT private.grant_api('public.staff_mark_ready(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.staff_list_vehicles()'::regprocedure, 'authenticated');
SELECT private.grant_api('public.staff_save_vehicle(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.retail_prices(jsonb)'::regprocedure, 'anon');
SELECT private.grant_api('public.place_order(jsonb)'::regprocedure, 'authenticated');
