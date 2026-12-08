-- 018: fast delivery extra charge, newest listings first, city areas (thanas) for the big cities.
-- (a) platform_settings.fast_extra_poisha: flat extra on the SUGGESTED delivery charge when the buyer chose fast delivery (admin can change it, audited).
--     Staff still confirm the real charge; the buyer sees the extra in the cart before ordering. Default BDT 50. DECISIONS #56.
-- (b) admin_list_listings: pending ones first, and the newest submission is on top (it was the oldest first, so new items sank to the bottom).
-- (c) upazilas: the 8 big cities only had their rural upazilas, so a buyer in Dhaka city could not pick Mirpur, Gulshan, ...; city thanas are added. DECISIONS #57.

ALTER TABLE public.platform_settings
  ADD COLUMN fast_extra_poisha BIGINT NOT NULL DEFAULT 5000,
  ADD CONSTRAINT ps_fast_extra CHECK (fast_extra_poisha BETWEEN 0 AND 100000000);

CREATE OR REPLACE FUNCTION private.settings_json(s public.platform_settings) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('commissionBps', s.commission_bps, 'updatedAt', s.updated_at,
    'updatedByName', (SELECT x.full_name FROM public.users x WHERE x.id = s.updated_by),
    'defaultRatePoisha', s.default_rate_poisha_per_kg, 'inspectionHours', s.inspection_hours,
    'transportDeductionPoisha', s.transport_deduction_poisha,
    'fastExtraPoisha', s.fast_extra_poisha)
$$;

CREATE OR REPLACE FUNCTION private.suggest_charge(oid bigint) RETURNS bigint LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN count(*) = 0 OR bool_or(x.rate IS NULL) THEN NULL ELSE sum(round(x.kg * x.rate))::bigint
                                                              + CASE WHEN (SELECT delivery_speed FROM public.orders WHERE id = oid) = 'fast'
                                                                     THEN (SELECT fast_extra_poisha FROM public.platform_settings WHERE id = 1) ELSE 0 END END
    FROM (SELECT oi.quantity * coalesce(oi.unit_weight_kg, 1) AS kg,
                 private.route_rate(oi.pickup_district_id, o.delivery_district_id) AS rate
            FROM public.order_items oi JOIN public.orders o ON o.id = oi.order_id WHERE oi.order_id = oid) x
$$;

CREATE OR REPLACE FUNCTION private.cart_view(bid bigint) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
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
  RETURN jsonb_build_object('lines', lines, 'count', n, 'problems', bad, 'totalPoisha', total, 'canCheckout', n > 0 AND bad = 0,
    'fastExtraPoisha', (SELECT fast_extra_poisha FROM public.platform_settings WHERE id = 1));
END $$;

CREATE OR REPLACE FUNCTION public.admin_set_delivery_settings(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; s public.platform_settings; old public.platform_settings; rate bigint; hrs bigint; ded bigint; fx bigint;
BEGIN
  u := private.cur_user(true);
  PERFORM private.need_role(u, ARRAY['admin']::public.user_role[]);
  rate := private.j_int(p, 'defaultRatePoisha', 0, 10000000, false);
  hrs  := private.j_int(p, 'inspectionHours', 1, 720, false);
  ded  := private.j_int(p, 'transportDeductionPoisha', 0, 100000000, false);
  fx   := private.j_int(p, 'fastExtraPoisha', 0, 100000000, false);
  IF rate IS NULL AND hrs IS NULL AND ded IS NULL AND fx IS NULL THEN PERFORM private.invalid('defaultRatePoisha', 'REQUIRED'); END IF;
  SELECT * INTO old FROM public.platform_settings WHERE id = 1 FOR UPDATE;
  UPDATE public.platform_settings
     SET default_rate_poisha_per_kg = coalesce(rate, default_rate_poisha_per_kg),
         inspection_hours = coalesce(hrs, inspection_hours),
         transport_deduction_poisha = coalesce(ded, transport_deduction_poisha),
         fast_extra_poisha = coalesce(fx, fast_extra_poisha),
         updated_by = u.id, updated_at = now()
   WHERE id = 1 RETURNING * INTO s;
  IF (s.default_rate_poisha_per_kg, s.inspection_hours, s.transport_deduction_poisha, s.fast_extra_poisha) IS DISTINCT FROM
     (old.default_rate_poisha_per_kg, old.inspection_hours, old.transport_deduction_poisha, old.fast_extra_poisha) THEN
    PERFORM private.audit(u.id, 'settings.delivery_changed', 'platform_settings', '1', NULL,
      jsonb_build_object('fromRate', old.default_rate_poisha_per_kg, 'toRate', s.default_rate_poisha_per_kg,
                         'fromHours', old.inspection_hours, 'toHours', s.inspection_hours,
                         'fromDeduction', old.transport_deduction_poisha, 'toDeduction', s.transport_deduction_poisha,
                         'fromFastExtra', old.fast_extra_poisha, 'toFastExtra', s.fast_extra_poisha));
  END IF;
  RETURN jsonb_build_object('settings', private.settings_json(s));
END $$;

CREATE OR REPLACE FUNCTION public.admin_list_listings(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u public.users; st text; q text; like_q text;
BEGIN
  u := private.need_admin();
  st := private.j_enum(p, 'status', ARRAY['draft', 'pending_review', 'live', 'paused', 'rejected', 'archived'], false);
  q := private.j_text(p, 'q', 1, 100, false);
  like_q := CASE WHEN q IS NULL THEN NULL ELSE private.like_pattern(q) END;
  RETURN jsonb_build_object('listings', coalesce((
    SELECT jsonb_agg(x ORDER BY (x ->> 'sortPending')::int DESC, x ->> 'submittedAt' DESC, (x ->> 'id')::bigint DESC) FROM (
      SELECT private.listing_card(l) || jsonb_build_object(
          'status', l.status, 'reviewReason', l.review_reason, 'submittedAt', l.submitted_at, 'farmerEmail', fu.email,
          'flaggedImageCount', (SELECT count(*) FROM public.listing_images i WHERE i.listing_id = l.id AND i.state = 'flagged'),
          'sortPending', (l.status = 'pending_review')::int) AS x
      FROM public.listings l JOIN public.crops c ON c.id = l.crop_id
      JOIN public.farmer_profiles fp ON fp.user_id = l.farmer_id JOIN public.users fu ON fu.id = l.farmer_id
      WHERE (st IS NULL OR l.status::text = st)
        AND (like_q IS NULL OR c.name_en ILIKE like_q OR c.name_bn ILIKE like_q OR fp.full_name ILIKE like_q)
      ORDER BY (l.status = 'pending_review') DESC, l.submitted_at DESC NULLS LAST, l.id DESC LIMIT 200) t), '[]'));
END $$;

-- ---------- (c) city areas ----------
INSERT INTO public.upazilas (district_id, name_en, name_bn)
SELECT d.id, v.en, v.bn
FROM (VALUES
 ('Dhaka','Adabor','আদাবর'),
 ('Dhaka','Badda','বাড্ডা'),
 ('Dhaka','Banani','বনানী'),
 ('Dhaka','Bangshal','বংশাল'),
 ('Dhaka','Cantonment','ক্যান্টনমেন্ট'),
 ('Dhaka','Chawkbazar','চকবাজার'),
 ('Dhaka','Dakshinkhan','দক্ষিণখান'),
 ('Dhaka','Darus Salam','দারুস সালাম'),
 ('Dhaka','Demra','ডেমরা'),
 ('Dhaka','Dhanmondi','ধানমন্ডি'),
 ('Dhaka','Gendaria','গেন্ডারিয়া'),
 ('Dhaka','Gulshan','গুলশান'),
 ('Dhaka','Hazaribagh','হাজারীবাগ'),
 ('Dhaka','Jatrabari','যাত্রাবাড়ী'),
 ('Dhaka','Kadamtali','কদমতলী'),
 ('Dhaka','Kafrul','কাফরুল'),
 ('Dhaka','Kalabagan','কলাবাগান'),
 ('Dhaka','Khilgaon','খিলগাঁও'),
 ('Dhaka','Khilkhet','খিলক্ষেত'),
 ('Dhaka','Kotwali','কোতোয়ালী'),
 ('Dhaka','Lalbagh','লালবাগ'),
 ('Dhaka','Mirpur','মিরপুর'),
 ('Dhaka','Mohammadpur','মোহাম্মদপুর'),
 ('Dhaka','Motijheel','মতিঝিল'),
 ('Dhaka','Mugda','মুগদা'),
 ('Dhaka','New Market','নিউ মার্কেট'),
 ('Dhaka','Pallabi','পল্লবী'),
 ('Dhaka','Paltan','পল্টন'),
 ('Dhaka','Ramna','রমনা'),
 ('Dhaka','Rampura','রামপুরা'),
 ('Dhaka','Sabujbagh','সবুজবাগ'),
 ('Dhaka','Shahbagh','শাহবাগ'),
 ('Dhaka','Shahjahanpur','শাহজাহানপুর'),
 ('Dhaka','Sher-e-Bangla Nagar','শেরেবাংলা নগর'),
 ('Dhaka','Shyampur','শ্যামপুর'),
 ('Dhaka','Sutrapur','সূত্রাপুর'),
 ('Dhaka','Tejgaon','তেজগাঁও'),
 ('Dhaka','Turag','তুরাগ'),
 ('Dhaka','Uttara','উত্তরা'),
 ('Dhaka','Uttar Khan','উত্তরখান'),
 ('Dhaka','Vatara','ভাটারা'),
 ('Dhaka','Wari','ওয়ারী'),
 ('Chattogram','Kotwali','কোতোয়ালী'),
 ('Chattogram','Panchlaish','পাঁচলাইশ'),
 ('Chattogram','Double Mooring','ডবলমুরিং'),
 ('Chattogram','Khulshi','খুলশী'),
 ('Chattogram','Pahartali','পাহাড়তলী'),
 ('Chattogram','Bandar','বন্দর'),
 ('Chattogram','Bayazid Bostami','বায়েজিদ বোস্তামী'),
 ('Chattogram','Chandgaon','চান্দগাঁও'),
 ('Chattogram','Chawkbazar','চকবাজার'),
 ('Chattogram','Halishahar','হালিশহর'),
 ('Chattogram','Patenga','পতেঙ্গা'),
 ('Chattogram','Karnaphuli','কর্ণফুলী'),
 ('Chattogram','Akbar Shah','আকবর শাহ'),
 ('Chattogram','Bakalia','বাকলিয়া'),
 ('Chattogram','Sadarghat','সদরঘাট'),
 ('Chattogram','EPZ','ইপিজেড'),
 ('Khulna','Khulna Sadar','খুলনা সদর'),
 ('Khulna','Sonadanga','সোনাডাঙ্গা'),
 ('Khulna','Daulatpur','দৌলতপুর'),
 ('Khulna','Khalishpur','খালিশপুর'),
 ('Khulna','Khan Jahan Ali','খানজাহান আলী'),
 ('Khulna','Labanchara','লবণচরা'),
 ('Khulna','Aranghata','আড়ংঘাটা'),
 ('Khulna','Harintana','হারিন্টানা'),
 ('Rajshahi','Boalia','বোয়ালিয়া'),
 ('Rajshahi','Rajpara','রাজপাড়া'),
 ('Rajshahi','Motihar','মতিহার'),
 ('Rajshahi','Shah Makhdum','শাহ মখদুম'),
 ('Rajshahi','Chandrima','চন্দ্রিমা'),
 ('Rajshahi','Kashiadanga','কাশিয়াডাঙ্গা'),
 ('Rajshahi','Damkura','দামকুড়া'),
 ('Sylhet','Kotwali','কোতোয়ালী'),
 ('Sylhet','Jalalabad','জালালাবাদ'),
 ('Sylhet','Moglabazar','মোগলাবাজার'),
 ('Sylhet','Shah Poran','শাহপরাণ'),
 ('Sylhet','Airport','বিমানবন্দর'),
 ('Barishal','Kotwali','কোতোয়ালী'),
 ('Barishal','Kawnia','কাউনিয়া'),
 ('Barishal','Bandar','বন্দর'),
 ('Barishal','Airport','বিমানবন্দর'),
 ('Gazipur','Tongi','টঙ্গী'),
 ('Gazipur','Gachha','গাছা'),
 ('Gazipur','Basan','বাসন'),
 ('Gazipur','Konabari','কোনাবাড়ী'),
 ('Gazipur','Pubail','পূবাইল'),
 ('Narayanganj','Fatullah','ফতুল্লা'),
 ('Narayanganj','Siddhirganj','সিদ্ধিরগঞ্জ'),
 ('Cumilla','Kotwali','কোতোয়ালী')
) AS v(district, en, bn)
JOIN public.districts d ON d.name_en = v.district
ON CONFLICT (district_id, name_en) DO NOTHING;
