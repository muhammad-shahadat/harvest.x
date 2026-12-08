-- Sample market prices (8 Dec 2026): 25 crops x 3 markets, observed today, valid for 7 days. Safe to run again the same day (nothing is added twice).
-- They are entered in the name of the owner's admin account (shahadat6640@gmail.com). Replace with real prices on /admin/prices;
-- an admin can also expire any of them by hand there. After 7 days they show as "old price" for 2 more days, then they disappear.
-- Run in the Supabase SQL Editor (or with the MCP execute_sql). Needs migration 003 (crops, markets) and the admin account to exist.
DO $$
DECLARE admin_id bigint; today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  SELECT id INTO admin_id FROM public.users WHERE email = 'shahadat6640@gmail.com' AND role = 'admin';
  IF admin_id IS NULL THEN RAISE EXCEPTION 'admin account shahadat6640@gmail.com not found'; END IF;

  INSERT INTO public.retail_prices (crop_id, market_id, kind, price_poisha, unit, observed_on, valid_until, source, created_by)
  SELECT c.id, m.id, 'retail', (p.bdt * (100 + m0.adj) )::bigint, p.unit::public.price_unit, today, today + 7, 'HarvestX demo survey', admin_id
  FROM (VALUES ('Potato', 38, 'kg'), ('Tomato', 60, 'kg'), ('Onion', 70, 'kg'), ('Garlic', 190, 'kg'), ('Ginger', 240, 'kg'), ('Turmeric', 260, 'kg'),
               ('Green chili', 120, 'kg'), ('Brinjal', 55, 'kg'), ('Cauliflower', 40, 'kg'), ('Cabbage', 30, 'kg'), ('Carrot', 50, 'kg'),
               ('Cucumber', 45, 'kg'), ('Pumpkin', 35, 'kg'), ('Bottle gourd', 40, 'kg'), ('Spinach', 30, 'kg'), ('Radish', 25, 'kg'),
               ('Okra', 80, 'kg'), ('Pointed gourd', 70, 'kg'), ('Sweet potato', 45, 'kg'), ('Papaya', 50, 'kg'), ('Banana', 70, 'dozen'),
               ('Lemon', 120, 'dozen'), ('Lentil', 130, 'kg'), ('Mustard', 140, 'kg'), ('Maize', 30, 'kg')) AS p(crop, bdt, unit)
  JOIN public.crops c ON c.name_en = p.crop
  CROSS JOIN (VALUES ('Dhaka Sadar Bazar', 0), ('Karwan Bazar', -4), ('Chattogram Sadar Bazar', 5)) AS m0(name, adj)
  JOIN public.markets m ON m.name_en = m0.name
  ON CONFLICT DO NOTHING;                                  -- one active price per crop + market + day
END $$;
