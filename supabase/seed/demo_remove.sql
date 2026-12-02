-- Removes ALL demo data made by demo_data.sql (accounts, profiles, listings, photos, prices, chats, reports, carts, orders, payments, refunds, shipments, complaints, payouts). Real users are never touched:
-- demo accounts are recognised by the e-mail domain @demo.harvestx.test.
DO $$
DECLARE ids bigint[];
BEGIN
  SELECT coalesce(array_agg(id), '{}') INTO ids FROM public.users WHERE email LIKE '%@demo.harvestx.test';
  -- audit_logs and verification_events point at people and are append-only. Demo people go away, so the demo actor is blanked in the log
  -- (the rows stay) and the verification history OF demo people is deleted. Same short switch-off, inside this one transaction.
  ALTER TABLE public.audit_logs DISABLE TRIGGER trg_audit_append_only;
  ALTER TABLE public.verification_events DISABLE TRIGGER trg_verif_events_append_only;
  UPDATE public.audit_logs SET actor_id = NULL WHERE actor_id = ANY (ids);
  UPDATE public.verification_events SET actor_id = NULL WHERE actor_id = ANY (ids) AND NOT (user_id = ANY (ids));
  DELETE FROM public.verification_events WHERE user_id = ANY (ids);
  ALTER TABLE public.audit_logs ENABLE TRIGGER trg_audit_append_only;
  ALTER TABLE public.verification_events ENABLE TRIGGER trg_verif_events_append_only;
  -- orders first (they point at listings and people). order_events is append-only (a trigger blocks DELETE), so the trigger is
  -- switched off just for this clean-up, inside this one transaction, and switched on again at once.
  ALTER TABLE public.order_events DISABLE TRIGGER trg_order_events_append_only;
  DELETE FROM public.order_events WHERE order_id IN (SELECT id FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids)) OR actor_id = ANY (ids);
  ALTER TABLE public.order_events ENABLE TRIGGER trg_order_events_append_only;
  -- delivery + payouts (Modules 8 and 9): shipment_events and payout_events are append-only too (same short switch-off). Vehicles and routes
  -- belong to HarvestX, not to a person, so they are left alone (delete them in the admin pages if they were only for the demo).
  ALTER TABLE public.shipment_events DISABLE TRIGGER trg_shipment_events_append_only;
  ALTER TABLE public.payout_events   DISABLE TRIGGER trg_payout_events_append_only;
  DELETE FROM public.shipment_events WHERE actor_id = ANY (ids)
     OR order_id IN (SELECT id FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids));
  DELETE FROM public.payout_events WHERE actor_id = ANY (ids)
     OR payout_id IN (SELECT id FROM public.payouts WHERE farmer_id = ANY (ids)
                      OR order_id IN (SELECT id FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids)));
  ALTER TABLE public.shipment_events ENABLE TRIGGER trg_shipment_events_append_only;
  ALTER TABLE public.payout_events   ENABLE TRIGGER trg_payout_events_append_only;
  DELETE FROM public.payouts WHERE farmer_id = ANY (ids) OR order_id IN (SELECT id FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids));
  UPDATE public.payouts SET recorded_by = NULL WHERE recorded_by = ANY (ids);
  DELETE FROM public.payout_details WHERE farmer_id = ANY (ids);
  UPDATE public.payout_details SET verified_by = NULL WHERE verified_by = ANY (ids);
  DELETE FROM public.complaints WHERE buyer_id = ANY (ids) OR order_id IN (SELECT id FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids));
  UPDATE public.complaints SET resolved_by = NULL WHERE resolved_by = ANY (ids);
  DELETE FROM public.pickup_items WHERE order_id IN (SELECT id FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids));
  DELETE FROM public.settlements WHERE order_id IN (SELECT id FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids));
  DELETE FROM public.shipments WHERE created_by = ANY (ids) OR order_id IN (SELECT id FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids));
  UPDATE public.delivery_routes SET updated_by = NULL WHERE updated_by = ANY (ids);
  UPDATE public.orders SET delivery_charge_set_by = NULL WHERE delivery_charge_set_by = ANY (ids);
  -- payments (Module 7): refunds are append-only too (same short switch-off), refunds before payments, payments before orders
  ALTER TABLE public.refunds DISABLE TRIGGER trg_refunds_append_only;
  DELETE FROM public.refunds WHERE actor_id = ANY (ids)
     OR payment_id IN (SELECT id FROM public.payments WHERE buyer_id = ANY (ids)
                       OR order_id IN (SELECT id FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids)));
  ALTER TABLE public.refunds ENABLE TRIGGER trg_refunds_append_only;
  DELETE FROM public.payments WHERE buyer_id = ANY (ids)
     OR order_id IN (SELECT id FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids));
  UPDATE public.platform_settings SET updated_by = NULL WHERE updated_by = ANY (ids);
  DELETE FROM public.order_items WHERE order_id IN (SELECT id FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids));
  DELETE FROM public.orders WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids);
  DELETE FROM public.cart_items WHERE buyer_id = ANY (ids) OR listing_id IN (SELECT id FROM public.listings WHERE farmer_id = ANY (ids));
  -- chat first (messages and reports point at listings and people)
  DELETE FROM public.reports WHERE reporter_id = ANY (ids) OR user_id = ANY (ids)
     OR listing_id IN (SELECT id FROM public.listings WHERE farmer_id = ANY (ids))
     OR message_id IN (SELECT m.id FROM public.messages m JOIN public.conversations c ON c.id = m.conversation_id
                       WHERE c.buyer_id = ANY (ids) OR c.farmer_id = ANY (ids) OR m.sender_id = ANY (ids));
  UPDATE public.reports SET resolved_by = NULL WHERE resolved_by = ANY (ids);
  DELETE FROM public.user_blocks WHERE blocker_id = ANY (ids) OR blocked_id = ANY (ids);
  DELETE FROM public.conversations WHERE buyer_id = ANY (ids) OR farmer_id = ANY (ids);   -- their messages go with them
  DELETE FROM public.retail_prices WHERE created_by = ANY (ids);
  DELETE FROM public.listings WHERE farmer_id = ANY (ids);          -- photos go with them
  DELETE FROM public.farmer_profiles WHERE user_id = ANY (ids);
  DELETE FROM public.buyer_profiles WHERE user_id = ANY (ids);
  DELETE FROM auth.users WHERE email LIKE '%@demo.harvestx.test';    -- also removes the identity and our public.users row
END $$;
