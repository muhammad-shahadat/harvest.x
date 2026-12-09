-- Migration 019: the buyer of an order sees the driver's name and phone once a vehicle is assigned (DECISIONS #59).
-- Only private.shipment_json changes (copied from 017). Farmers and other buyers still get no driver data.
-- No new table, no new function, so no new grants.

CREATE OR REPLACE FUNCTION private.shipment_json(sh public.shipments, viewer public.users) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE staff boolean := viewer.role IN ('admin', 'operator'); v public.vehicles; its jsonb; evs jsonb;
  -- the buyer of THIS order also gets the driver's name and phone (DECISIONS #59); farmers still do not
  mine boolean := EXISTS (SELECT 1 FROM public.orders o WHERE o.id = sh.order_id AND o.buyer_id = viewer.id);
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
                                                                          'driverName', CASE WHEN staff OR mine THEN v.driver_name END, 'driverPhone', CASE WHEN staff OR mine THEN v.driver_phone END,
                                                                          'type', v.vehicle_type, 'plate', v.plate) END,
    'pickupLocation', sh.pickup_location, 'pickupWindow', sh.pickup_window, 'packageCount', sh.package_count, 'packagingNote', sh.packaging_note, 'readyAt', sh.ready_at,
    'pickedUpAt', sh.picked_up_at, 'pickedPackageCount', sh.picked_package_count, 'grade', sh.grade, 'pickupNote', sh.pickup_note,
    'hasPickupProof', sh.pickup_proof_path IS NOT NULL,
    'deliveredAt', sh.delivered_at, 'recipientName', sh.recipient_name, 'deliveryNote', sh.delivery_note,
    'hasDeliveryProof', sh.delivery_proof_path IS NOT NULL, 'inspectionDeadline', sh.inspection_deadline,
    'transportCostPoisha', CASE WHEN staff THEN sh.transport_cost_poisha END,
    'items', its, 'events', evs);
END $$;
