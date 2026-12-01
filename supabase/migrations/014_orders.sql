-- Module 6 (FR-19 to FR-22): shopping cart, orders, farmer accept/reject, buyer cancel, admin view of all orders.
-- Same conventions as 004-013. Payment is NOT in this migration (Module 7 comes later).
--
-- In simple words:
--   * An APPROVED buyer puts live listings into a cart (saved in the database). No stock is held by the cart.
--   * "Place order" turns the cart into ONE order PER FARMER, in ONE transaction. Stock is taken from the listings at that moment
--     (race-safe), and the price/crop/unit are copied into the order (snapshot), so later listing edits never change old orders.
--   * Status: placed -> accepted | rejected | cancelled ; accepted -> completed | cancelled.
--       - farmer: accept or reject (reason needed)       - buyer: cancel while "placed"
--       - admin: cancel (reason needed) or mark completed (demo: there is no delivery module yet). Both are audited.
--     Rejected / cancelled orders give the stock back, exactly once (the status change and the stock return are one transaction,
--     and the order row is locked first, so two clicks or two people cannot return it twice).
--   * Every status change is also written to order_events (append-only, with time) = the timestamped history of FR-21.
--   * Other people's orders are 404. The delivery phone number is never copied into an order (C11).
--   * DECISIONS #34-#36 explain the three places where we differ from the FRS text.

-- =====================================================================================================
-- 1. Tables (all closed: RLS on, no policies; access only through the functions below)
-- =====================================================================================================
CREATE TYPE public.order_status AS ENUM ('placed', 'accepted', 'rejected', 'cancelled', 'completed');

CREATE TABLE public.cart_items (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  buyer_id   BIGINT NOT NULL REFERENCES public.buyer_profiles(user_id) ON DELETE CASCADE,
  listing_id BIGINT NOT NULL REFERENCES public.listings(id),
  quantity   NUMERIC(12,3) NOT NULL,                          -- in the listing's own unit (kg for kg listings)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cart_one_line_per_listing UNIQUE (buyer_id, listing_id),
  CONSTRAINT cart_quantity_range CHECK (quantity > 0 AND quantity <= 10000000)
);
CREATE TRIGGER trg_cart_items_updated BEFORE UPDATE ON public.cart_items FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
ALTER TABLE public.cart_items ENABLE ROW LEVEL SECURITY;

CREATE TABLE public.orders (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  buyer_id             BIGINT NOT NULL REFERENCES public.buyer_profiles(user_id),
  farmer_id            BIGINT NOT NULL REFERENCES public.farmer_profiles(user_id),
  status               public.order_status NOT NULL DEFAULT 'placed',
  status_reason        TEXT,                                  -- why rejected / cancelled (required when rejected)
  subtotal_poisha      BIGINT NOT NULL,                       -- sum of the lines. Delivery, fees and discounts are added by later modules.
  -- delivery address SNAPSHOT (copied from the buyer's saved address; no phone number, C11)
  delivery_label       TEXT NOT NULL,
  delivery_line        TEXT NOT NULL,
  delivery_district_id SMALLINT NOT NULL REFERENCES public.districts(id),
  delivery_upazila_id  INTEGER NOT NULL,
  buyer_note           TEXT,
  -- the status the buyer has already seen: "status <> buyer_seen_status" = a change the buyer has not opened yet (menu badge)
  buyer_seen_status    public.order_status NOT NULL DEFAULT 'placed',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (delivery_upazila_id, delivery_district_id) REFERENCES public.upazilas(id, district_id),
  CONSTRAINT order_two_people       CHECK (buyer_id <> farmer_id),
  CONSTRAINT order_subtotal_range   CHECK (subtotal_poisha > 0 AND subtotal_poisha <= 9000000000000000),
  CONSTRAINT order_reason_required  CHECK (status <> 'rejected' OR status_reason IS NOT NULL),
  CONSTRAINT order_text_lengths     CHECK (length(coalesce(status_reason, '')) <= 500 AND length(coalesce(buyer_note, '')) <= 500)
);
CREATE INDEX idx_orders_buyer  ON public.orders (buyer_id, id DESC);
CREATE INDEX idx_orders_farmer ON public.orders (farmer_id, status, id DESC);
CREATE INDEX idx_orders_status ON public.orders (status, id DESC);
CREATE TRIGGER trg_orders_updated BEFORE UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

-- One row per listing in the order. Everything the order needs is COPIED here (FR-21 snapshot).
CREATE TABLE public.order_items (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id          BIGINT NOT NULL REFERENCES public.orders(id),
  listing_id        BIGINT NOT NULL REFERENCES public.listings(id),
  crop_id           INTEGER NOT NULL REFERENCES public.crops(id),
  crop_name_en      TEXT NOT NULL,
  crop_name_bn      TEXT NOT NULL,
  variety           TEXT,
  unit              public.listing_unit NOT NULL,
  unit_weight_kg    NUMERIC(10,3),
  pickup_district_id SMALLINT NOT NULL REFERENCES public.districts(id),   -- aggregation group of clarification C1 (Module 5 later)
  quantity          NUMERIC(12,3) NOT NULL,
  unit_price_poisha BIGINT NOT NULL,                                       -- price per unit AT THE TIME of the order
  line_total_poisha BIGINT NOT NULL,
  CONSTRAINT order_item_unique_listing UNIQUE (order_id, listing_id),
  CONSTRAINT order_item_quantity CHECK (quantity > 0 AND quantity <= 10000000),
  CONSTRAINT order_item_price    CHECK (unit_price_poisha > 0 AND unit_price_poisha <= 100000000),
  -- the total can never disagree with quantity x price (rounded to a whole poisha)
  CONSTRAINT order_item_total    CHECK (line_total_poisha = round(quantity * unit_price_poisha))
);
CREATE INDEX idx_order_items_order ON public.order_items (order_id);
CREATE INDEX idx_order_items_listing ON public.order_items (listing_id);
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;

-- Timestamped history of every status change (FR-21). Append-only like audit_logs.
CREATE TABLE public.order_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    BIGINT NOT NULL REFERENCES public.orders(id),
  actor_id    BIGINT NOT NULL REFERENCES public.users(id),
  actor_role  public.user_role NOT NULL,
  from_status public.order_status,                            -- NULL = the order was just created
  to_status   public.order_status NOT NULL,
  reason      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_order_events_order ON public.order_events (order_id, id);
CREATE TRIGGER trg_order_events_append_only BEFORE UPDATE OR DELETE ON public.order_events FOR EACH ROW EXECUTE FUNCTION public.forbid_change();
ALTER TABLE public.order_events ENABLE ROW LEVEL SECURITY;

-- =====================================================================================================
-- 2. Helpers (schema private: the API roles cannot call them)
-- =====================================================================================================
-- Order number shown to people: HX-000123
CREATE FUNCTION private.order_no(oid bigint) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT 'HX-' || lpad(oid::text, 6, '0')
$$;

-- money of one line: quantity x price per unit, rounded to a whole poisha (same rule as the CHECK on order_items)
CREATE FUNCTION private.line_total(qty numeric, price bigint) RETURNS bigint LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT round(qty * price)::bigint
$$;

-- Why can this cart line NOT be ordered right now? NULL = it can. Used by the cart page AND again inside place_order.
CREATE FUNCTION private.cart_issue(l public.listings, farmer_status public.account_status, qty numeric) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE
    WHEN l.status <> 'live' OR farmer_status = 'banned'                           THEN 'UNAVAILABLE'   -- same rule as browsing
    WHEN l.asking_price_poisha IS NULL                                            THEN 'NO_PRICE'      -- "price negotiable": talk in chat first
    WHEN l.available_from > (now() AT TIME ZONE 'Asia/Dhaka')::date               THEN 'UPCOMING'
    WHEN l.quantity_available < qty                                               THEN 'LOW_STOCK'
    WHEN qty < l.min_purchase_qty                                                 THEN 'BELOW_MIN'
    ELSE NULL END
$$;

-- quantity typed by the user: > 0, up to 3 decimals; counted units (piece, dozen, bundle) must be whole numbers
CREATE FUNCTION private.order_qty(p jsonb, k text, u public.listing_unit) RETURNS numeric LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v numeric := private.j_dec(p, k, '^[0-9]{1,9}(\.[0-9]{1,3})?$', 'INVALID_QUANTITY', true);
BEGIN
  IF v <= 0 OR v > 10000000 THEN PERFORM private.invalid(k, 'INVALID_QUANTITY'); END IF;
  IF u IN ('piece', 'dozen', 'bundle') AND v <> trunc(v) THEN PERFORM private.invalid(k, 'INVALID_QUANTITY'); END IF;
  RETURN v;
END $$;

-- one status change = one history row
CREATE FUNCTION private.order_event(oid bigint, actor public.users, from_st public.order_status, to_st public.order_status, why text)
RETURNS void LANGUAGE sql SET search_path = '' AS $$
  INSERT INTO public.order_events (order_id, actor_id, actor_role, from_status, to_status, reason) VALUES (oid, actor.id, actor.role, from_st, to_st, why)
$$;

-- Give the stock of an order back to its listings. Callers MUST have locked the order row and changed its status first,
-- so this runs exactly once per order. Listings are locked in id order (same order as place_order: no deadlock).
CREATE FUNCTION private.release_stock(oid bigint) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE it record;
BEGIN
  FOR it IN SELECT listing_id, quantity FROM public.order_items WHERE order_id = oid ORDER BY listing_id LOOP
    UPDATE public.listings SET quantity_available = least(10000000, quantity_available + it.quantity) WHERE id = it.listing_id;
  END LOOP;
END $$;

-- The cart of one buyer, with a problem code on every line that cannot be ordered.
CREATE FUNCTION private.cart_view(bid bigint) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE lines jsonb; total bigint; n int; bad int;
BEGIN
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', ci.id, 'listingId', l.id, 'farmerId', l.farmer_id, 'farmerName', fp.full_name,
      'cropNameEn', c.name_en, 'cropNameBn', c.name_bn, 'variety', l.variety, 'unit', l.unit,
      'quantity', ci.quantity, 'unitPricePoisha', l.asking_price_poisha,
      'lineTotalPoisha', CASE WHEN l.asking_price_poisha IS NULL THEN NULL ELSE private.line_total(ci.quantity, l.asking_price_poisha) END,
      'quantityAvailable', l.quantity_available, 'minPurchaseQty', l.min_purchase_qty,
      'thumbnailUrl', (SELECT li.url FROM public.listing_images li WHERE li.listing_id = l.id AND li.state <> 'admin_rejected' ORDER BY li.position LIMIT 1),
      'issue', private.cart_issue(l, fu.status, ci.quantity)) ORDER BY l.farmer_id, ci.id), '[]') INTO lines
  FROM public.cart_items ci
  JOIN public.listings l ON l.id = ci.listing_id
  JOIN public.crops c ON c.id = l.crop_id
  JOIN public.farmer_profiles fp ON fp.user_id = l.farmer_id
  JOIN public.users fu ON fu.id = l.farmer_id
  WHERE ci.buyer_id = bid;
  SELECT coalesce(sum((x ->> 'lineTotalPoisha')::bigint), 0), count(*), count(*) FILTER (WHERE jsonb_typeof(x -> 'issue') <> 'null')
    INTO total, n, bad FROM jsonb_array_elements(lines) x;
  RETURN jsonb_build_object('lines', lines, 'count', n, 'problems', bad, 'totalPoisha', total, 'canCheckout', n > 0 AND bad = 0);
END $$;

-- One order as a list card.
CREATE FUNCTION private.order_card(o public.orders, viewer public.users) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE names jsonb; n int;
BEGIN
  SELECT count(*), coalesce(jsonb_agg(jsonb_build_object('en', crop_name_en, 'bn', crop_name_bn) ORDER BY id) FILTER (WHERE rn <= 3), '[]') INTO n, names
  FROM (SELECT oi.*, row_number() OVER (ORDER BY oi.id) AS rn FROM public.order_items oi WHERE oi.order_id = o.id) q;
  RETURN jsonb_build_object(
    'id', o.id, 'orderNo', private.order_no(o.id), 'status', o.status, 'subtotalPoisha', o.subtotal_poisha,
    'createdAt', o.created_at, 'updatedAt', o.updated_at,
    'buyerName', (SELECT bp.business_name FROM public.buyer_profiles bp WHERE bp.user_id = o.buyer_id),
    'farmerName', (SELECT fp.full_name FROM public.farmer_profiles fp WHERE fp.user_id = o.farmer_id),
    'itemCount', n, 'crops', names,
    -- for the buyer: the status changed since they last opened it. for the farmer: waiting for their answer.
    'unseen', CASE WHEN viewer.id = o.buyer_id THEN o.status <> o.buyer_seen_status ELSE false END,
    'needsAction', viewer.id = o.farmer_id AND o.status = 'placed');
END $$;

-- One order in full (items, address, history). `names` = true only for admins: the history then shows WHO acted.
CREATE FUNCTION private.order_detail(o public.orders, viewer public.users, names boolean) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE items jsonb; events jsonb; d public.districts; up public.upazilas;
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
  RETURN private.order_card(o, viewer) || jsonb_build_object(
    'statusReason', o.status_reason, 'buyerNote', o.buyer_note,
    'deliveryLabel', o.delivery_label, 'deliveryLine', o.delivery_line,
    'deliveryDistrictNameEn', d.name_en, 'deliveryDistrictNameBn', d.name_bn,
    'deliveryUpazilaNameEn', up.name_en, 'deliveryUpazilaNameBn', up.name_bn,
    'items', items, 'events', events,
    'canCancel',  viewer.id = o.buyer_id  AND o.status = 'placed',
    'canAccept',  viewer.id = o.farmer_id AND o.status = 'placed',
    'canReject',  viewer.id = o.farmer_id AND o.status = 'placed',
    'canAdminCancel',   viewer.role = 'admin' AND o.status IN ('placed', 'accepted'),
    'canAdminComplete', viewer.role = 'admin' AND o.status = 'accepted');
END $$;

-- =====================================================================================================
-- 3. API: cart (approved buyers only)
-- =====================================================================================================
-- Putting something in the cart is the start of new activity, so a suspended buyer cannot. Looking and removing is always allowed.
CREATE FUNCTION public.cart_add(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; lid bigint; l public.listings; fu public.users; cur numeric; qty numeric; newq numeric; issue text;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  PERFORM private.need_active(u);
  lid := private.j_int(p, 'listingId', 1, 9007199254740991);
  PERFORM 1 FROM public.users WHERE id = u.id FOR UPDATE;      -- one cart change at a time per buyer: the 30-line limit cannot be beaten by two clicks at once
  SELECT * INTO l FROM public.listings WHERE id = lid;
  SELECT * INTO fu FROM public.users WHERE id = l.farmer_id;
  IF l.id IS NULL OR l.status <> 'live' OR fu.status = 'banned' THEN PERFORM private.fail('LISTING_NOT_FOUND', 404, NULL); END IF;
  qty := private.order_qty(p, 'quantity', l.unit);
  SELECT quantity INTO cur FROM public.cart_items WHERE buyer_id = u.id AND listing_id = lid;
  IF cur IS NULL AND (SELECT count(*) FROM public.cart_items WHERE buyer_id = u.id) >= 30 THEN PERFORM private.fail('CART_FULL', 409, NULL); END IF;
  newq := coalesce(cur, 0) + qty;                                -- adding the same listing again = more of it
  IF newq > 10000000 THEN PERFORM private.invalid('quantity', 'INVALID_QUANTITY'); END IF;
  issue := private.cart_issue(l, fu.status, newq);
  IF issue = 'NO_PRICE'  THEN PERFORM private.fail('PRICE_NEGOTIABLE', 409, NULL); END IF;
  IF issue = 'UPCOMING'  THEN PERFORM private.fail('NOT_AVAILABLE_YET', 409, NULL); END IF;
  IF issue = 'LOW_STOCK' THEN PERFORM private.fail('NOT_ENOUGH_STOCK', 409, NULL); END IF;
  IF issue = 'BELOW_MIN' THEN PERFORM private.fail('QUANTITY_BELOW_MINIMUM', 400, NULL); END IF;
  INSERT INTO public.cart_items (buyer_id, listing_id, quantity) VALUES (u.id, lid, newq)
  ON CONFLICT (buyer_id, listing_id) DO UPDATE SET quantity = excluded.quantity;
  RETURN jsonb_build_object('cart', private.cart_view(u.id));
END $$;

-- Change the quantity of a line already in the cart (replaces the old quantity).
CREATE FUNCTION public.cart_set(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; lid bigint; l public.listings; fu public.users; qty numeric; issue text;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  PERFORM private.need_active(u);
  lid := private.j_int(p, 'listingId', 1, 9007199254740991);
  PERFORM 1 FROM public.users WHERE id = u.id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM public.cart_items WHERE buyer_id = u.id AND listing_id = lid) THEN PERFORM private.fail('CART_ITEM_NOT_FOUND', 404, NULL); END IF;
  SELECT * INTO l FROM public.listings WHERE id = lid;
  SELECT * INTO fu FROM public.users WHERE id = l.farmer_id;
  qty := private.order_qty(p, 'quantity', l.unit);
  issue := private.cart_issue(l, fu.status, qty);
  IF issue = 'UNAVAILABLE' THEN PERFORM private.fail('LISTING_NOT_FOUND', 404, NULL); END IF;
  IF issue = 'NO_PRICE'  THEN PERFORM private.fail('PRICE_NEGOTIABLE', 409, NULL); END IF;
  IF issue = 'UPCOMING'  THEN PERFORM private.fail('NOT_AVAILABLE_YET', 409, NULL); END IF;
  IF issue = 'LOW_STOCK' THEN PERFORM private.fail('NOT_ENOUGH_STOCK', 409, NULL); END IF;
  IF issue = 'BELOW_MIN' THEN PERFORM private.fail('QUANTITY_BELOW_MINIMUM', 400, NULL); END IF;
  UPDATE public.cart_items SET quantity = qty WHERE buyer_id = u.id AND listing_id = lid;
  RETURN jsonb_build_object('cart', private.cart_view(u.id));
END $$;

CREATE FUNCTION public.cart_remove(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; lid bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  lid := private.j_int(p, 'listingId', 1, 9007199254740991);
  DELETE FROM public.cart_items WHERE buyer_id = u.id AND listing_id = lid;
  IF NOT FOUND THEN PERFORM private.fail('CART_ITEM_NOT_FOUND', 404, NULL); END IF;
  RETURN jsonb_build_object('cart', private.cart_view(u.id));
END $$;

CREATE FUNCTION public.get_cart() RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  RETURN jsonb_build_object('cart', private.cart_view(u.id));
END $$;

-- =====================================================================================================
-- 4. API: place an order (FR-19, FR-20, FR-21)
-- =====================================================================================================
-- Cart -> one order per farmer, all in this ONE call (= one transaction: either every order is made or none is).
--   * the buyer row is locked first, so a double click waits and then finds an empty cart (CART_EMPTY) - no double orders
--   * the listings are locked in id order, then every line is checked again, then stock is taken with a conditional UPDATE
--     (two buyers can never take the same last kilogram)
CREATE FUNCTION public.place_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; aid bigint; a public.addresses; note text; probs jsonb; n int; fr record; it record; oid bigint; sub bigint; made jsonb := '[]';
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  PERFORM private.need_active(u);
  aid := private.j_int(p, 'addressId', 1, 9007199254740991);
  note := private.j_text(p, 'note', 1, 500, false);
  PERFORM 1 FROM public.users WHERE id = u.id FOR UPDATE;
  SELECT * INTO a FROM public.addresses WHERE id = aid AND user_id = u.id;       -- somebody else's address = not found
  IF a.id IS NULL THEN PERFORM private.fail('ADDRESS_NOT_FOUND', 404, NULL); END IF;

  SELECT count(*) INTO n FROM public.cart_items WHERE buyer_id = u.id;
  IF n = 0 THEN PERFORM private.fail('CART_EMPTY', 409, NULL); END IF;

  PERFORM 1 FROM public.listings WHERE id IN (SELECT listing_id FROM public.cart_items WHERE buyer_id = u.id) ORDER BY id FOR UPDATE;

  SELECT coalesce(jsonb_agg(jsonb_build_object('listingId', l.id, 'issue', private.cart_issue(l, fu.status, ci.quantity)) ORDER BY l.id), '[]') INTO probs
  FROM public.cart_items ci JOIN public.listings l ON l.id = ci.listing_id JOIN public.users fu ON fu.id = l.farmer_id
  WHERE ci.buyer_id = u.id AND private.cart_issue(l, fu.status, ci.quantity) IS NOT NULL;
  IF jsonb_array_length(probs) > 0 THEN PERFORM private.fail('CART_HAS_PROBLEMS', 409, probs); END IF;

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
      IF NOT FOUND THEN PERFORM private.fail('NOT_ENOUGH_STOCK', 409, NULL); END IF;   -- cannot happen after the checks above; the safety net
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

-- =====================================================================================================
-- 5. API: orders of the buyer and of the farmer
-- =====================================================================================================
CREATE FUNCTION public.list_my_orders(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; st text; rows jsonb;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  st := private.j_enum(p, 'status', ARRAY['placed', 'accepted', 'rejected', 'cancelled', 'completed'], false);
  SELECT coalesce(jsonb_agg(private.order_card(o, u) ORDER BY o.id DESC), '[]') INTO rows
  FROM (SELECT * FROM public.orders WHERE buyer_id = u.id AND (st IS NULL OR status = st::public.order_status) ORDER BY id DESC LIMIT 100) o;
  RETURN jsonb_build_object('orders', rows);
END $$;

CREATE FUNCTION public.list_farmer_orders(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; st text; rows jsonb;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['farmer']::public.user_role[]);
  st := private.j_enum(p, 'status', ARRAY['placed', 'accepted', 'rejected', 'cancelled', 'completed'], false);
  SELECT coalesce(jsonb_agg(private.order_card(o, u) ORDER BY o.id DESC), '[]') INTO rows
  FROM (SELECT * FROM public.orders WHERE farmer_id = u.id AND (st IS NULL OR status = st::public.order_status) ORDER BY id DESC LIMIT 100) o;
  RETURN jsonb_build_object('orders', rows);
END $$;

-- One order for the buyer or the farmer of it. Anybody else (even an admin) gets ORDER_NOT_FOUND (admins use admin_get_order).
-- Opening it as the buyer marks the current status as seen (the badge goes away).
CREATE FUNCTION public.get_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint;
BEGIN
  u := private.cur_user(true);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  SELECT * INTO o FROM public.orders WHERE id = oid AND u.id IN (buyer_id, farmer_id);
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF u.id = o.buyer_id AND o.status <> o.buyer_seen_status THEN
    UPDATE public.orders SET buyer_seen_status = status WHERE id = o.id RETURNING * INTO o;
  END IF;
  RETURN jsonb_build_object('order', private.order_detail(o, u, false));
END $$;

-- Number of things that need my attention (menu badges): farmer = orders waiting for an answer, buyer = status changes not opened yet.
-- `cart` = lines in the buyer's cart.
CREATE FUNCTION public.orders_unread() RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; n bigint := 0; c bigint := 0;
BEGIN
  u := private.cur_user(true);
  IF u.role = 'farmer' THEN
    SELECT count(*) INTO n FROM public.orders WHERE farmer_id = u.id AND status = 'placed';
  ELSIF u.role = 'buyer' THEN
    SELECT count(*) INTO n FROM public.orders WHERE buyer_id = u.id AND status <> buyer_seen_status;
    SELECT count(*) INTO c FROM public.cart_items WHERE buyer_id = u.id;
  END IF;
  RETURN jsonb_build_object('unread', n, 'cart', c);
END $$;

-- The buyer cancels while the farmer has not answered yet (status "placed"). The order row is locked, so a farmer
-- accepting at the same moment and the buyer cancelling cannot both win: the second one gets INVALID_ORDER_STATE.
-- A suspended buyer may still cancel (that finishes old work, it does not start new activity).
CREATE FUNCTION public.cancel_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; why text;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['buyer']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  why := private.j_text(p, 'reason', 1, 500, false);
  SELECT * INTO o FROM public.orders WHERE id = oid AND buyer_id = u.id FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'placed' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  UPDATE public.orders SET status = 'cancelled', status_reason = why, buyer_seen_status = 'cancelled' WHERE id = o.id RETURNING * INTO o;
  PERFORM private.release_stock(o.id);
  PERFORM private.order_event(o.id, u, 'placed', 'cancelled', why);
  RETURN jsonb_build_object('order', private.order_detail(o, u, false));
END $$;

-- Farmer answers. A suspended farmer can still answer orders that already exist (FR-2: finish existing work).
CREATE FUNCTION public.farmer_accept_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['farmer']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  SELECT * INTO o FROM public.orders WHERE id = oid AND farmer_id = u.id FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'placed' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  UPDATE public.orders SET status = 'accepted' WHERE id = o.id RETURNING * INTO o;
  PERFORM private.order_event(o.id, u, 'placed', 'accepted', NULL);
  RETURN jsonb_build_object('order', private.order_detail(o, u, false));
END $$;

CREATE FUNCTION public.farmer_reject_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; why text;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['farmer']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  why := private.j_text(p, 'reason', 3, 500, true);                        -- the buyer must be told why
  SELECT * INTO o FROM public.orders WHERE id = oid AND farmer_id = u.id FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'placed' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  UPDATE public.orders SET status = 'rejected', status_reason = why WHERE id = o.id RETURNING * INTO o;
  PERFORM private.release_stock(o.id);
  PERFORM private.order_event(o.id, u, 'placed', 'rejected', why);
  RETURN jsonb_build_object('order', private.order_detail(o, u, false));
END $$;

-- =====================================================================================================
-- 6. API: admin (all orders, cancel, mark completed). Admin only; every change is audited.
-- =====================================================================================================
-- Filters: status, q (order number like HX-000123 or 123, or part of the buyer / farmer name), beforeId (next page).
-- Also returns how many orders each status has (for the tabs). No phone numbers or e-mail addresses are returned.
CREATE FUNCTION public.admin_list_orders(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; st text; q text; pat text; qid bigint; before_id bigint; lim int; rows jsonb; counts jsonb; more boolean; ids bigint[];
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  st := private.j_enum(p, 'status', ARRAY['placed', 'accepted', 'rejected', 'cancelled', 'completed'], false);
  q := private.j_text(p, 'q', 1, 80, false);
  before_id := private.j_int(p, 'beforeId', 1, 9007199254740991, false);
  lim := coalesce(private.j_int(p, 'limit', 1, 100, false), 50);
  IF q IS NOT NULL THEN
    pat := private.like_pattern(q);
    IF q ~* '^(hx-?)?[0-9]{1,15}$' THEN qid := regexp_replace(q, '[^0-9]', '', 'g')::bigint; END IF;
  END IF;

  -- first find the ids of this page (one extra id tells us if there is a next page), then build the cards
  SELECT array_agg(t.id ORDER BY t.id DESC) INTO ids FROM (
    SELECT o2.id FROM public.orders o2
    LEFT JOIN public.buyer_profiles bp ON bp.user_id = o2.buyer_id
    LEFT JOIN public.users bu ON bu.id = o2.buyer_id
    LEFT JOIN public.farmer_profiles fp ON fp.user_id = o2.farmer_id
    WHERE (st IS NULL OR o2.status = st::public.order_status)
      AND (before_id IS NULL OR o2.id < before_id)
      AND (q IS NULL OR o2.id = qid OR bp.business_name ILIKE pat OR bu.full_name ILIKE pat OR fp.full_name ILIKE pat)
    ORDER BY o2.id DESC LIMIT lim + 1) t;
  more := coalesce(array_length(ids, 1), 0) > lim;
  IF more THEN ids := ids[1:lim]; END IF;
  SELECT coalesce(jsonb_agg(private.order_card(o, u) ORDER BY o.id DESC), '[]') INTO rows FROM public.orders o WHERE o.id = ANY (coalesce(ids, '{}'));
  SELECT coalesce(jsonb_object_agg(status, n), '{}') INTO counts FROM (SELECT status, count(*) AS n FROM public.orders GROUP BY status) c;
  RETURN jsonb_build_object('orders', rows, 'hasMore', more, 'counts', counts);
END $$;

CREATE FUNCTION public.admin_get_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  SELECT * INTO o FROM public.orders WHERE id = oid;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

CREATE FUNCTION public.admin_cancel_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint; why text; prev public.order_status;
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
  PERFORM private.audit(u.id, 'order.admin_cancelled', 'order', o.id::text, why, jsonb_build_object('from', prev, 'orderNo', private.order_no(o.id)));
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- Demo shortcut: there is no delivery module yet, so an admin marks an accepted order as completed.
-- Module 8 (delivery) will replace this with the real delivery flow.
CREATE FUNCTION public.admin_complete_order(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; o public.orders; oid bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  oid := private.j_int(p, 'orderId', 1, 9007199254740991);
  SELECT * INTO o FROM public.orders WHERE id = oid FOR UPDATE;
  IF o.id IS NULL THEN PERFORM private.fail('ORDER_NOT_FOUND', 404, NULL); END IF;
  IF o.status <> 'accepted' THEN PERFORM private.fail('INVALID_ORDER_STATE', 409, NULL); END IF;
  UPDATE public.orders SET status = 'completed' WHERE id = o.id RETURNING * INTO o;
  PERFORM private.order_event(o.id, u, 'accepted', 'completed', NULL);
  PERFORM private.audit(u.id, 'order.admin_completed', 'order', o.id::text, NULL, jsonb_build_object('orderNo', private.order_no(o.id)));
  RETURN jsonb_build_object('order', private.order_detail(o, u, true));
END $$;

-- =====================================================================================================
-- 7. Who may call what (logged-in only; the role is checked inside each function)
-- =====================================================================================================
SELECT private.grant_api('public.cart_add(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.cart_set(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.cart_remove(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.get_cart()'::regprocedure, 'authenticated');
SELECT private.grant_api('public.place_order(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.list_my_orders(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.list_farmer_orders(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.get_order(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.orders_unread()'::regprocedure, 'authenticated');
SELECT private.grant_api('public.cancel_order(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.farmer_accept_order(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.farmer_reject_order(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_list_orders(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_get_order(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_cancel_order(jsonb)'::regprocedure, 'authenticated');
SELECT private.grant_api('public.admin_complete_order(jsonb)'::regprocedure, 'authenticated');
