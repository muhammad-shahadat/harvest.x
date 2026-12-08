// Module 8: manual delivery with HarvestX's own transport (FR-26 to FR-30), delivery income and complaints.
const { reset, call, codeOf, sql, rawAs, close } = require('./helpers');
const F = require('./fixtures');

beforeEach(reset);
afterAll(close);

describe('the whole flow', () => {
  test('placed -> accepted -> charge -> paid -> ready -> vehicle -> pickup -> on the way -> delivered -> accepted -> payout pending', async () => {
    const w = await F.world();
    const id = await F.accepted(w);
    // before staff confirm the charge the buyer cannot pay
    let d = (await call(w.b1, 'get_order', { orderId: id })).order;
    expect(d).toMatchObject({ canPay: false, awaitingDeliveryCharge: true });
    expect(await codeOf(call(w.b1, 'pay_order', { orderId: id, method: 'bkash' }))).toBe('DELIVERY_CHARGE_REQUIRED');
    // staff: the suggestion for 20 kg x 300 = 6000
    const s = (await call(w.admin, 'staff_get_order', { orderId: id })).order;
    expect(s.suggestedChargePoisha).toBe(6000);
    await call(w.admin, 'staff_set_delivery', { orderId: id, pickupDate: await F.day(1), deliveryDate: await F.day(2) });
    d = (await call(w.b1, 'get_order', { orderId: id })).order;
    expect(d).toMatchObject({ canPay: true, deliveryChargePoisha: 6000 });
    const p = (await call(w.b1, 'pay_order', { orderId: id, method: 'nagad' })).payment;
    expect(p).toMatchObject({ status: 'paid', productPoisha: 90000, deliveryChargePoisha: 6000, amountPoisha: 96000 });
    // farmer: ready
    await call(w.f1, 'farmer_save_pickup', { orderId: id, location: 'Farm gate, Savar', window: '8am - 10am', packageCount: 4, ready: true });
    const vid = await F.vehicle(w);
    await call(w.admin, 'staff_assign_vehicle', { orderId: id, vehicleId: vid });
    await call(w.op, 'staff_record_pickup', { orderId: id, packageCount: 4, grade: 'B', items: await F.pickupItems(id) });
    await call(w.op, 'staff_update_shipment', { orderId: id, status: 'in_transit' });
    d = (await call(w.op, 'staff_update_shipment', { orderId: id, status: 'delivered', recipientName: 'Karim' })).order;
    expect(d.shipment.status).toBe('delivered');
    expect(d.shipment.inspectionDeadline).toBeTruthy();
    await call(w.b1, 'buyer_accept_delivery', { orderId: id });
    const o = await F.row(`SELECT status, accepted_via FROM orders WHERE id = $1`, [id]);
    expect(o).toMatchObject({ status: 'completed', accepted_via: 'buyer' });
    const po = await F.payoutOf(id);
    expect(po).toMatchObject({ status: 'pending' });
    expect(Number(po.amount_poisha)).toBe(85500);
  });
});

describe('settings and routes', () => {
  test('only the admin changes delivery settings; values are checked and the change is audited', async () => {
    const w = await F.world();
    for (const who of [w.op, w.b1, w.f1, w.g]) expect(await codeOf(call(who, 'admin_set_delivery_settings', { defaultRatePoisha: 500 }))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'admin_set_delivery_settings', { defaultRatePoisha: 500 }))).toBe('42501');
    expect(await codeOf(call(w.admin, 'admin_set_delivery_settings', { inspectionHours: 0 }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.admin, 'admin_set_delivery_settings', { defaultRatePoisha: -1 }))).toBe('VALIDATION_ERROR');
    const r = await call(w.admin, 'admin_set_delivery_settings', { defaultRatePoisha: 500, inspectionHours: 12, transportDeductionPoisha: 1000 });
    expect(JSON.stringify(r)).toMatch(/500/);
    expect(await F.audits('settings.delivery_changed')).toBe(1);
    const id = await F.accepted(w);
    expect((await call(w.admin, 'staff_get_order', { orderId: id })).order.suggestedChargePoisha).toBe(10000);   // 20 kg x 500
  });

  test('a route with its own rate beats the default; a route marked "not supported" blocks new orders', async () => {
    const w = await F.world();
    const sm = await F.row(`SELECT pickup_district_id AS p, delivery_district_id AS d FROM (SELECT l.district_id AS pickup_district_id FROM listings l WHERE l.id = $1) a, (SELECT district_id AS delivery_district_id FROM addresses WHERE id = $2) b`, [w.l1, w.a1]);
    await call(w.admin, 'admin_save_route', { pickupDistrictId: sm.p, deliveryDistrictId: sm.d, ratePoisha: 450 });
    const id = await F.accepted(w);
    expect((await call(w.admin, 'staff_get_order', { orderId: id })).order.suggestedChargePoisha).toBe(9000);
    // not supported: new orders are refused, and an order placed earlier cannot be accepted
    const id2 = await F.placed(w, 10);
    await call(w.admin, 'admin_save_route', { pickupDistrictId: sm.p, deliveryDistrictId: sm.d, supported: false });
    expect(await codeOf(call(w.f1, 'farmer_accept_order', { orderId: id2 }))).toBe('ROUTE_NOT_SUPPORTED');
    await call(w.b1, 'cart_add', { listingId: w.l1, quantity: 10 });
    expect(await codeOf(call(w.b1, 'place_order', { addressId: w.a1 }))).toBe('ROUTE_NOT_SUPPORTED');
    for (const who of [w.op, w.b1, w.f1]) expect(await codeOf(call(who, 'admin_save_route', { pickupDistrictId: sm.p, deliveryDistrictId: sm.d, ratePoisha: 1 }))).toBe('FORBIDDEN');
    expect((await call(w.admin, 'admin_list_routes')).routes.length).toBeGreaterThan(0);
  });
});

describe('staff_set_delivery: charge and dates', () => {
  test('admin and operator can; buyers, farmers, general users and visitors cannot', async () => {
    const w = await F.world();
    const id = await F.accepted(w);
    const arg = { orderId: id, pickupDate: await F.day(1), deliveryDate: await F.day(2) };
    for (const who of [w.b1, w.f1, w.g]) expect(await codeOf(call(who, 'staff_set_delivery', arg))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'staff_set_delivery', arg))).toBe('42501');
    expect((await call(w.op, 'staff_set_delivery', { ...arg, chargePoisha: 7000 })).order.deliveryChargePoisha).toBe(7000);
    expect(await F.audits('delivery.charge_set')).toBe(1);
  });

  test('checks: dates, order state, unknown order; charge 0 is allowed', async () => {
    const w = await F.world();
    const placed = await F.placed(w);
    const ok = { pickupDate: await F.day(1), deliveryDate: await F.day(2) };
    expect(await codeOf(call(w.admin, 'staff_set_delivery', { orderId: placed, ...ok }))).toBe('INVALID_ORDER_STATE');   // not accepted yet
    expect(await codeOf(call(w.admin, 'staff_set_delivery', { orderId: 999999, ...ok }))).toBe('ORDER_NOT_FOUND');
    await call(w.f1, 'farmer_accept_order', { orderId: placed });
    expect(await codeOf(call(w.admin, 'staff_set_delivery', { orderId: placed, pickupDate: await F.day(-1), deliveryDate: await F.day(2) }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.admin, 'staff_set_delivery', { orderId: placed, pickupDate: await F.day(3), deliveryDate: await F.day(2) }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.admin, 'staff_set_delivery', { orderId: placed, ...ok, chargePoisha: -5 }))).toBe('VALIDATION_ERROR');
    expect((await call(w.admin, 'staff_set_delivery', { orderId: placed, ...ok, chargePoisha: 0 })).order.deliveryChargePoisha).toBe(0);
  });

  test('the charge can be corrected until the buyer starts paying; then it is locked', async () => {
    const w = await F.world();
    const id = await F.scheduled(w, { charge: 6000 });
    const again = { orderId: id, pickupDate: await F.day(2), deliveryDate: await F.day(3), chargePoisha: 5000 };
    expect((await call(w.admin, 'staff_set_delivery', again)).order.deliveryChargePoisha).toBe(5000);
    expect((await sql(`SELECT count(*) AS n FROM shipments WHERE order_id = $1`, [id])).rows[0].n).toBe('1');   // one shipment, dates updated
    await call(w.b1, 'pay_order', { orderId: id, method: 'bkash' });
    expect(await codeOf(call(w.admin, 'staff_set_delivery', { ...again, chargePoisha: 1 }))).toBe('CHARGE_LOCKED');
  });

  test('the farmer never sees the delivery charge; the buyer does; the receipt has the charge line', async () => {
    const w = await F.world();
    const id = await F.paid(w, { charge: 6000 });
    expect((await call(w.f1, 'get_order', { orderId: id })).order.deliveryChargePoisha).toBeNull();
    expect((await call(w.b1, 'get_order', { orderId: id })).order.deliveryChargePoisha).toBe(6000);
    const list = (await call(w.f1, 'list_farmer_orders', {})).orders.find((x) => x.id === id);
    expect(list.deliveryChargePoisha).toBeNull();
    const rc = await call(w.b1, 'get_receipt', { orderId: id });
    expect(JSON.stringify(rc)).toMatch(/6000/);
  });
});

describe('vehicles', () => {
  test('staff manage the list; inactive vehicles cannot be assigned; plates are unique', async () => {
    const w = await F.world();
    for (const who of [w.b1, w.f1, w.g]) expect(await codeOf(call(who, 'staff_list_vehicles'))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'staff_list_vehicles'))).toBe('42501');
    await call(w.op, 'staff_save_vehicle', { name: 'Pickup A', vehicleType: 'pickup', plate: 'dhaka-metro-1', driverName: 'Rafiq', driverPhone: '01712345678' });
    expect(await codeOf(call(w.admin, 'staff_save_vehicle', { name: 'Pickup B', vehicleType: 'pickup', plate: 'DHAKA-METRO-1', driverName: 'Rafiq', driverPhone: '01712345678' }))).toBe('VALIDATION_ERROR');
    const vid = Number((await sql(`SELECT id FROM vehicles`)).rows[0].id);
    expect(await codeOf(call(w.admin, 'staff_save_vehicle', { vehicleId: 99999, name: 'Van X', vehicleType: 'van', plate: 'ZZ-1', driverName: 'Rafiq', driverPhone: '01712345678' }))).toBe('VEHICLE_NOT_FOUND');
    await call(w.admin, 'staff_save_vehicle', { vehicleId: vid, name: 'Pickup A', vehicleType: 'pickup', plate: 'DHAKA-METRO-1', driverName: 'Rafiq', driverPhone: '01712345678', active: false });
    const id = await F.paid(w);
    expect(await codeOf(call(w.admin, 'staff_assign_vehicle', { orderId: id, vehicleId: vid }))).toBe('VEHICLE_NOT_FOUND');
  });
});

describe('farmer: pickup details and "ready"', () => {
  test('only the farmer of the order; the order must be paid; ready is stored', async () => {
    const w = await F.world();
    const id = await F.scheduled(w);
    const arg = { orderId: id, location: 'Farm gate, Savar', window: '8am - 10am', packageCount: 3 };
    expect(await codeOf(call(w.f1, 'farmer_save_pickup', { ...arg, ready: true }))).toBe('PAYMENT_REQUIRED');   // "ready" needs a paid order
    await call(w.f1, 'farmer_save_pickup', arg);                                                              // the details alone can be saved before
    await call(w.b1, 'pay_order', { orderId: id, method: 'bkash' });
    expect(await codeOf(call(w.f2, 'farmer_save_pickup', arg))).toBe('ORDER_NOT_FOUND');          // another farmer: 404
    for (const who of [w.b1, w.g, w.admin]) expect(await codeOf(call(who, 'farmer_save_pickup', arg))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'farmer_save_pickup', arg))).toBe('42501');
    expect(await codeOf(call(w.f1, 'farmer_save_pickup', { ...arg, packageCount: 0 }))).toBe('VALIDATION_ERROR');
    const s1 = (await call(w.f1, 'farmer_save_pickup', arg)).order.shipment;
    expect(s1.readyAt).toBeNull();
    const s2 = (await call(w.f1, 'farmer_save_pickup', { ...arg, ready: true })).order.shipment;
    expect(s2.readyAt).toBeTruthy();
    expect(s2).toMatchObject({ pickupLocation: 'Farm gate, Savar', packageCount: 3 });
  });
});

describe('staff: vehicle and pickup record', () => {
  test('the order of steps is enforced', async () => {
    const w = await F.world();
    const sched = await F.scheduled(w);
    const vid = await F.vehicle(w);
    expect(await codeOf(call(w.admin, 'staff_assign_vehicle', { orderId: sched, vehicleId: vid }))).toBe('PAYMENT_REQUIRED');
    await call(w.b1, 'pay_order', { orderId: sched, method: 'bkash' });
    const items = await F.pickupItems(sched);
    const rec = { orderId: sched, packageCount: 2, grade: 'A', items };
    expect(await codeOf(call(w.op, 'staff_record_pickup', rec))).toBe('NOT_READY_FOR_PICKUP');
    await call(w.f1, 'farmer_save_pickup', { orderId: sched, location: 'Farm gate', window: '8am - 10am', packageCount: 2, ready: true });
    expect(await codeOf(call(w.op, 'staff_record_pickup', rec))).toBe('VEHICLE_REQUIRED');
    await call(w.op, 'staff_assign_vehicle', { orderId: sched, vehicleId: vid });
    for (const who of [w.b1, w.f1, w.g]) expect(await codeOf(call(who, 'staff_record_pickup', rec))).toBe('FORBIDDEN');
    await call(w.op, 'staff_record_pickup', rec);
    expect(await codeOf(call(w.op, 'staff_record_pickup', rec))).toBe('INVALID_SHIPMENT_STATE');          // only once
    expect(await codeOf(call(w.op, 'staff_assign_vehicle', { orderId: sched, vehicleId: vid }))).toBe('INVALID_SHIPMENT_STATE');
  });

  test('pickup lines must be complete, unique and never more than ordered; grade is checked', async () => {
    const w = await F.world();
    const id = await F.paid(w);
    await call(w.f1, 'farmer_save_pickup', { orderId: id, location: 'Farm gate', window: '8am - 10am', packageCount: 2, ready: true });
    await call(w.admin, 'staff_assign_vehicle', { orderId: id, vehicleId: await F.vehicle(w) });
    const items = await F.pickupItems(id);
    const base = { orderId: id, packageCount: 2, grade: 'A' };
    expect(await codeOf(call(w.op, 'staff_record_pickup', { ...base, items: [] }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.op, 'staff_record_pickup', { ...base }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.op, 'staff_record_pickup', { ...base, items: [{ orderItemId: items[0].orderItemId, actualQuantity: '20.001' }] }))).toBe('VALIDATION_ERROR');   // more than ordered
    expect(await codeOf(call(w.op, 'staff_record_pickup', { ...base, items: [{ orderItemId: 424242, actualQuantity: '1' }] }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.op, 'staff_record_pickup', { ...base, items: [items[0], items[0]] }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.op, 'staff_record_pickup', { ...base, grade: 'D', items }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.op, 'staff_record_pickup', { ...base, items: [{ ...items[0], actualQuantity: '-1' }] }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.op, 'staff_record_pickup', { ...base, items, proofPath: 'nobody/file.jpg' }))).toBe('INVALID_IMAGE');
    const proof = await F.fakeProofUpload(w.op);
    await call(w.op, 'staff_record_pickup', { ...base, items, proofPath: proof });
    expect((await sql(`SELECT count(*) AS n FROM pickup_items WHERE order_id = $1`, [id])).rows[0].n).toBe('1');
    expect((await call(w.op, 'get_proof_path', { orderId: id, kind: 'pickup' })).path).toBe(proof);
  });

  test('less than ordered: the buyer gets the missing product money back at once; the farmer is paid for what was taken', async () => {
    const w = await F.world();
    const id = await F.pickedUp(w, { charge: 6000, factor: 0.5 });              // 10 of 20 kg = 45000 of 90000
    const pay = await F.payOf(id);
    expect(pay).toMatchObject({ status: 'paid' });
    expect(Number(pay.refunded_poisha)).toBe(45000);
    expect(Number(pay.refunded_product_poisha)).toBe(45000);
    expect(Number(pay.refunded_delivery_poisha)).toBe(0);
    const rf = await F.row(`SELECT kind, amount_poisha, product_part_poisha, delivery_part_poisha FROM refunds WHERE payment_id = $1`, [pay.id]);
    expect(rf).toMatchObject({ kind: 'adjustment' });
    expect(Number(rf.product_part_poisha)).toBe(45000);
    // farmer: 45000 - 5% = 42750
    const s = await F.row(`SELECT * FROM settlements WHERE order_id = $1`, [id]);
    expect(Number(s.ordered_value_poisha)).toBe(90000);
    expect(Number(s.actual_value_poisha)).toBe(45000);
    expect((await call(w.f1, 'get_order', { orderId: id })).order.farmerMoney).toMatchObject({ netPoisha: 42750, commissionPoisha: 2250 });
    expect(await F.audits('delivery.pickup_recorded')).toBe(1);
  });

  test('full quantity: no refund at all', async () => {
    const w = await F.world();
    const id = await F.pickedUp(w);
    expect(Number((await F.payOf(id)).refunded_poisha)).toBe(0);
  });

  test('after the pickup the admin cannot cancel the order any more (the goods are with us)', async () => {
    const w = await F.world();
    const id = await F.pickedUp(w);
    expect(await codeOf(call(w.admin, 'admin_cancel_order', { orderId: id, reason: 'Changed my mind' }))).toBe('SHIPMENT_STARTED');
    const id2 = await F.paid(w);                                                   // before the pickup it still works and refunds all
    expect((await call(w.admin, 'admin_cancel_order', { orderId: id2, reason: 'Farmer has no goods' })).order.status).toBe('cancelled');
    expect((await F.payOf(id2)).status).toBe('refunded');
  });
});

describe('on the way and delivered', () => {
  test('transitions are enforced; delivered needs a recipient name or a photo and starts the inspection time', async () => {
    const w = await F.world();
    const id = await F.pickedUp(w);
    const up = (status, extra = {}) => call(w.op, 'staff_update_shipment', { orderId: id, status, ...extra });
    expect(await codeOf(up('delivered'))).toBe('DELIVERY_PROOF_REQUIRED');                                    // even straight from "picked up"
    expect(await codeOf(up('delivery_exception'))).toBe('VALIDATION_ERROR');                                 // an exception needs a note
    expect(await codeOf(up('picked_up'))).toBe('VALIDATION_ERROR');                                          // not a status staff can set
    for (const who of [w.b1, w.f1, w.g]) expect(await codeOf(call(who, 'staff_update_shipment', { orderId: id, status: 'in_transit' }))).toBe('FORBIDDEN');
    await up('in_transit');
    await up('delivery_attempted', { note: 'Shop closed' });
    await up('in_transit');
    await up('delivery_exception', { note: 'Road blocked' });
    await up('in_transit');
    expect(await codeOf(up('delivered'))).toBe('DELIVERY_PROOF_REQUIRED');
    expect(await codeOf(up('delivered', { proofPath: 'nobody/x.jpg' }))).toBe('INVALID_IMAGE');
    const d = (await up('delivered', { proofPath: await F.fakeProofUpload(w.op) })).order;
    expect(d.shipment.status).toBe('delivered');
    const hrs = Number((await F.row(`SELECT extract(epoch FROM (inspection_deadline - delivered_at)) / 3600 AS h FROM shipments WHERE order_id = $1`, [id])).h);
    expect(Math.round(hrs)).toBe(24);
    expect(await codeOf(up('in_transit'))).toBe('INVALID_SHIPMENT_STATE');                                   // delivered is final
    const ev = (await call(w.admin, 'staff_get_order', { orderId: id })).order.shipment.events.map((e) => e.toStatus);
    expect(ev).toEqual(['scheduled', 'picked_up', 'in_transit', 'delivery_attempted', 'in_transit', 'delivery_exception', 'in_transit', 'delivered']);
  });

  test('the transport cost is only for staff and is part of the delivery profit', async () => {
    const w = await F.world();
    const id = await F.delivered(w, { charge: 6000 });
    expect(await codeOf(call(w.b1, 'staff_set_transport_cost', { orderId: id, costPoisha: 2000 }))).toBe('FORBIDDEN');
    expect(await codeOf(call(w.op, 'staff_set_transport_cost', { orderId: id, costPoisha: -1 }))).toBe('VALIDATION_ERROR');
    await call(w.op, 'staff_set_transport_cost', { orderId: id, costPoisha: 2500 });
    expect((await call(w.f1, 'get_order', { orderId: id })).order.shipment.transportCostPoisha).toBeNull();
    expect((await call(w.b1, 'get_order', { orderId: id })).order.shipment.transportCostPoisha).toBeNull();
    const inc = (await call(w.admin, 'admin_income')).income;
    expect(inc).toMatchObject({ deliveryIncomePoisha: 6000, transportCostPoisha: 2500, deliveryProfitPoisha: 3500 });
  });
});

describe('buyer: accept or report a problem', () => {
  test('only the buyer of the order, only after delivery; accepting twice is refused', async () => {
    const w = await F.world();
    const id = await F.pickedUp(w);
    expect(await codeOf(call(w.b1, 'buyer_accept_delivery', { orderId: id }))).toBe('INVALID_ORDER_STATE');   // not delivered yet
    await call(w.op, 'staff_update_shipment', { orderId: id, status: 'in_transit' });
    await call(w.op, 'staff_update_shipment', { orderId: id, status: 'delivered', recipientName: 'Karim' });
    expect(await codeOf(call(w.b2, 'buyer_accept_delivery', { orderId: id }))).toBe('ORDER_NOT_FOUND');        // another buyer: 404
    for (const who of [w.f1, w.admin, w.g]) expect(await codeOf(call(who, 'buyer_accept_delivery', { orderId: id }))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'buyer_accept_delivery', { orderId: id }))).toBe('42501');
    await call(w.b1, 'buyer_accept_delivery', { orderId: id });
    expect(await codeOf(call(w.b1, 'buyer_accept_delivery', { orderId: id }))).toBe('INVALID_ORDER_STATE');
    expect(await codeOf(call(w.b1, 'buyer_report_problem', { orderId: id, kind: 'damaged', details: 'Too late for this' }))).toBe('INVALID_ORDER_STATE');
  });

  test('a problem report: checked input, once only, blocks acceptance, and the buyer can attach his own photo', async () => {
    const w = await F.world();
    const id = await F.delivered(w);
    const rep = { orderId: id, kind: 'damaged', details: 'Half of the tomatoes are crushed' };
    expect(await codeOf(call(w.b1, 'buyer_report_problem', { ...rep, kind: 'late' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.b1, 'buyer_report_problem', { ...rep, details: 'abc' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.b1, 'buyer_report_problem', { ...rep, photoPath: 'nobody/p.jpg' }))).toBe('INVALID_IMAGE');
    expect(await codeOf(call(w.b2, 'buyer_report_problem', rep))).toBe('ORDER_NOT_FOUND');
    for (const who of [w.f1, w.admin, w.g]) expect(await codeOf(call(who, 'buyer_report_problem', rep))).toBe('FORBIDDEN');
    const photo = await F.fakeProofUpload(w.b1);
    const d = (await call(w.b1, 'buyer_report_problem', { ...rep, photoPath: photo })).order;
    expect(d.complaint).toMatchObject({ kind: 'damaged', status: 'open' });
    expect(await codeOf(call(w.b1, 'buyer_report_problem', rep))).toBe('COMPLAINT_EXISTS');
    expect(await codeOf(call(w.b1, 'buyer_accept_delivery', { orderId: id }))).toBe('COMPLAINT_EXISTS');
    expect(await F.payoutOf(id)).toBeUndefined();                                   // payout is frozen: no payout before the complaint is closed
    expect((await call(w.b1, 'get_proof_path', { orderId: id, kind: 'complaint' })).path).toBe(photo);
    expect(await codeOf(call(w.f1, 'get_proof_path', { orderId: id, kind: 'complaint' }))).toBe('FILE_NOT_FOUND');   // the farmer does not get the buyer's photo path
    expect(await codeOf(call(w.f2, 'get_proof_path', { orderId: id, kind: 'delivery' }))).toBe('ORDER_NOT_FOUND');
  });

  test('inspection time over: no complaint any more, and the order is accepted by itself (no scheduler: the next read does it)', async () => {
    const w = await F.world();
    const id = await F.delivered(w);
    await sql(`UPDATE shipments SET delivered_at = now() - interval '30 hours', inspection_deadline = now() - interval '6 hours' WHERE order_id = $1`, [id]);
    expect(await codeOf(call(w.b1, 'buyer_report_problem', { orderId: id, kind: 'damaged', details: 'I noticed it only today' }))).toBe('INSPECTION_CLOSED');
    const d = (await call(w.b1, 'get_order', { orderId: id })).order;
    expect(d.status).toBe('completed');
    expect(await F.row(`SELECT accepted_via FROM orders WHERE id = $1`, [id])).toMatchObject({ accepted_via: 'auto' });
    expect(await F.payoutOf(id)).toMatchObject({ status: 'pending' });
  });

  test('an open complaint is never auto-accepted', async () => {
    const w = await F.world();
    const id = await F.delivered(w);
    await call(w.b1, 'buyer_report_problem', { orderId: id, kind: 'spoiled', details: 'Smells bad when opened' });
    await sql(`UPDATE shipments SET delivered_at = now() - interval '30 hours', inspection_deadline = now() - interval '6 hours' WHERE order_id = $1`, [id]);
    expect((await call(w.b1, 'get_order', { orderId: id })).order.status).toBe('accepted');
    expect((await call(w.admin, 'staff_list_deliveries', { stage: 'complaint' })).orders.length).toBeGreaterThan(0);
    expect(await F.payoutOf(id)).toBeUndefined();
  });
});

describe('admin: resolve a complaint', () => {
  test('refund: partial product refund, then the order is closed and the payout counts the refund', async () => {
    const w = await F.world();
    const id = await F.delivered(w, { charge: 6000 });
    await call(w.b1, 'buyer_report_problem', { orderId: id, kind: 'damaged', details: 'Half of it is crushed' });
    const cid = Number((await sql(`SELECT id FROM complaints WHERE order_id = $1`, [id])).rows[0].id);
    for (const who of [w.op, w.b1, w.f1, w.g]) expect(await codeOf(call(who, 'admin_resolve_complaint', { complaintId: cid, resolution: 'refund', amountPoisha: 1000, reason: 'ok' }))).toBe('FORBIDDEN');
    expect(await codeOf(call(w.admin, 'admin_resolve_complaint', { complaintId: cid, resolution: 'refund', amountPoisha: 1000 }))).toBe('VALIDATION_ERROR');   // reason needed
    expect(await codeOf(call(w.admin, 'admin_resolve_complaint', { complaintId: 9999, resolution: 'rejected', reason: 'No such' }))).toBe('COMPLAINT_NOT_FOUND');
    expect(await codeOf(call(w.admin, 'admin_resolve_complaint', { complaintId: cid, resolution: 'refund', amountPoisha: 99999999, reason: 'Too much' }))).toBe('REFUND_EXCEEDS_PAID');
    await call(w.admin, 'admin_resolve_complaint', { complaintId: cid, resolution: 'refund', amountPoisha: 30000, reason: 'Half crushed, agreed by phone' });
    expect(await F.row(`SELECT status, accepted_via FROM orders o WHERE o.id = $1`, [id])).toMatchObject({ status: 'completed', accepted_via: 'resolution' });
    const pay = await F.payOf(id);
    expect(Number(pay.refunded_poisha)).toBe(30000);
    const po = await F.payoutOf(id);
    expect(Number(po.amount_poisha)).toBe(60000 - 3000);                              // (90000 - 30000) - 5%
    expect(await codeOf(call(w.admin, 'admin_resolve_complaint', { complaintId: cid, resolution: 'rejected', reason: 'Again' }))).toBe('INVALID_COMPLAINT_STATE');
    expect(await F.audits('complaint.resolved')).toBe(1);
  });

  test('rejected: no refund, the order is closed and the farmer gets his full amount', async () => {
    const w = await F.world();
    const id = await F.delivered(w);
    await call(w.b1, 'buyer_report_problem', { orderId: id, kind: 'not_as_described', details: 'Smaller than the photo' });
    const cid = Number((await sql(`SELECT id FROM complaints WHERE order_id = $1`, [id])).rows[0].id);
    await call(w.admin, 'admin_resolve_complaint', { complaintId: cid, resolution: 'rejected', reason: 'Goods match the listing' });
    expect(Number((await F.payOf(id)).refunded_poisha)).toBe(0);
    expect(Number((await F.payoutOf(id)).amount_poisha)).toBe(85500);
    expect((await call(w.f1, 'get_order', { orderId: id })).order.complaint).not.toBeUndefined();
  });

  test('a complaint refund with no amount returns all the PRODUCT money (the delivery charge stays); nothing is left to pay the farmer: no payout row', async () => {
    const w = await F.world();
    const id = await F.delivered(w, { charge: 6000 });
    await call(w.b1, 'buyer_report_problem', { orderId: id, kind: 'spoiled', details: 'All of it is spoiled' });
    const cid = Number((await sql(`SELECT id FROM complaints WHERE order_id = $1`, [id])).rows[0].id);
    await call(w.admin, 'admin_resolve_complaint', { complaintId: cid, resolution: 'refund', reason: 'Everything spoiled' });
    const pay = await F.payOf(id);
    expect(pay.status).toBe('paid');                                               // 6000 of delivery charge is not refunded
    expect(Number(pay.refunded_product_poisha)).toBe(90000);
    expect(Number(pay.refunded_delivery_poisha)).toBe(0);
    expect(await F.payoutOf(id)).toBeUndefined();
  });
});

describe('races', () => {
  test('RACE: the buyer double-clicks accept: one wins, one payout', async () => {
    const w = await F.world();
    const id = await F.delivered(w);
    const rs = await Promise.allSettled(Array.from({ length: 5 }, () => call(w.b1, 'buyer_accept_delivery', { orderId: id })));
    expect(rs.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect((await sql(`SELECT count(*) AS n FROM payouts WHERE order_id = $1`, [id])).rows[0].n).toBe('1');
    expect(await F.audits('order.accepted')).toBeGreaterThanOrEqual(0);
  });

  test('RACE: accept and report at once: exactly one of them wins', async () => {
    const w = await F.world();
    const id = await F.delivered(w);
    const rs = await Promise.allSettled([
      call(w.b1, 'buyer_accept_delivery', { orderId: id }),
      call(w.b1, 'buyer_report_problem', { orderId: id, kind: 'damaged', details: 'Crushed boxes at the door' }),
    ]);
    expect(rs.filter((r) => r.status === 'fulfilled').length).toBe(1);
    const status = (await F.row(`SELECT status FROM orders WHERE id = $1`, [id])).status;
    const complaints = Number((await sql(`SELECT count(*) AS n FROM complaints WHERE order_id = $1`, [id])).rows[0].n);
    expect(status === 'completed' ? complaints === 0 : complaints === 1).toBe(true);
  });

  test('RACE: inspection time over, and many reads + a report at once: the order is accepted once, the report is refused', async () => {
    const w = await F.world();
    const id = await F.delivered(w);
    await sql(`UPDATE shipments SET delivered_at = now() - interval '30 hours', inspection_deadline = now() - interval '6 hours' WHERE order_id = $1`, [id]);
    const rs = await Promise.allSettled([
      ...Array.from({ length: 4 }, () => call(w.b1, 'get_order', { orderId: id })),
      call(w.b1, 'buyer_report_problem', { orderId: id, kind: 'damaged', details: 'Crushed boxes at the door' }),
      call(w.admin, 'admin_list_payouts', {}),
    ]);
    expect(rs.slice(0, 4).every((r) => r.status === 'fulfilled')).toBe(true);
    expect(rs[4].status).toBe('rejected');
    expect((await sql(`SELECT count(*) AS n FROM payouts WHERE order_id = $1`, [id])).rows[0].n).toBe('1');
    expect((await sql(`SELECT count(*) AS n FROM complaints WHERE order_id = $1`, [id])).rows[0].n).toBe('0');
  });

  test('RACE: the buyer pays while staff change the charge: the payment always matches the charge on the order', async () => {
    const w = await F.world();
    const id = await F.scheduled(w, { charge: 6000 });
    await Promise.allSettled([
      call(w.b1, 'pay_order', { orderId: id, method: 'bkash' }),
      call(w.admin, 'staff_set_delivery', { orderId: id, pickupDate: await F.day(2), deliveryDate: await F.day(3), chargePoisha: 9000 }),
    ]);
    const o = await F.row(`SELECT delivery_charge_poisha AS c FROM orders WHERE id = $1`, [id]);
    const p = await F.row(`SELECT delivery_charge_poisha AS c, amount_poisha AS a FROM payments WHERE order_id = $1 AND status = 'paid'`, [id]);
    expect(p.c).toBe(o.c);
    expect(Number(p.a)).toBe(90000 + Number(o.c));
  });

  test('RACE: two admins resolve the same complaint: one wins', async () => {
    const w = await F.world();
    const id = await F.delivered(w);
    await call(w.b1, 'buyer_report_problem', { orderId: id, kind: 'damaged', details: 'Crushed boxes at the door' });
    const cid = Number((await sql(`SELECT id FROM complaints WHERE order_id = $1`, [id])).rows[0].id);
    const rs = await Promise.allSettled([
      call(w.admin, 'admin_resolve_complaint', { complaintId: cid, resolution: 'refund', amountPoisha: 40000, reason: 'Refund half' }),
      call(w.admin, 'admin_resolve_complaint', { complaintId: cid, resolution: 'refund', amountPoisha: 40000, reason: 'Refund half' }),
      call(w.admin, 'admin_resolve_complaint', { complaintId: cid, resolution: 'rejected', reason: 'No problem seen' }),
    ]);
    expect(rs.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect((await sql(`SELECT count(*) AS n FROM payouts WHERE order_id = $1`, [id])).rows[0].n).toBe('1');
  });
});

describe('visitors and database rules', () => {
  test('visitors cannot call any new delivery function', async () => {
    for (const fn of ['admin_list_routes', 'staff_list_vehicles', 'admin_income']) expect(await codeOf(call(null, fn))).toBe('42501');
    for (const fn of ['staff_get_order', 'staff_list_deliveries', 'staff_assign_vehicle', 'staff_set_transport_cost', 'buyer_report_problem', 'admin_resolve_complaint', 'get_proof_path', 'admin_save_route']) {
      expect(await codeOf(call(null, fn, { orderId: 1 }))).toBe('42501');
    }
  });

  test('the new tables are closed to the API roles, and the history tables are append-only', async () => {
    const w = await F.world();
    const id = await F.delivered(w);
    for (const t of ['shipments', 'shipment_events', 'pickup_items', 'settlements', 'complaints', 'vehicles', 'delivery_routes', 'payouts', 'payout_events', 'payout_details']) {
      expect(await rawAs(w.b1, `SELECT * FROM public.${t}`)).toEqual([]);                       // row level security, no policy
      expect(await rawAs(null, `SELECT * FROM public.${t}`)).toEqual([]);
    }
    await expect(sql(`UPDATE shipment_events SET note = 'x' WHERE order_id = $1`, [id])).rejects.toBeTruthy();
    await expect(sql(`DELETE FROM shipment_events WHERE order_id = $1`, [id])).rejects.toBeTruthy();
  });

  test('the database refuses a delivered shipment without proof, and a second shipment for one order', async () => {
    const w = await F.world();
    const id = await F.pickedUp(w);
    await expect(sql(`UPDATE shipments SET status = 'delivered', delivered_at = now(), inspection_deadline = now() + interval '1 day' WHERE order_id = $1`, [id])).rejects.toMatchObject({ code: '23514' });
    await expect(sql(`INSERT INTO shipments (order_id, pickup_date, delivery_date, created_by) VALUES ($1, current_date, current_date, (SELECT id FROM users LIMIT 1))`, [id])).rejects.toMatchObject({ code: '23505' });
  });
});
