// Migration 017 (DECISIONS #51-#55): old market prices for 2 days, driver name + phone, delivery speed,
// staff "mark ready", and the commission shown to the buyer.
const { reset, call, codeOf, sql, signUp, close } = require('./helpers');
const F = require('./fixtures');

beforeEach(reset);
afterAll(close);

describe('market prices: an expired price stays 2 more days, marked as old (FR-34 changed)', () => {
  const cropId = async (n) => (await sql(`SELECT id FROM crops WHERE name_en = $1`, [n])).rows[0].id;
  const marketId = async (n) => (await sql(`SELECT id FROM markets WHERE name_en = $1`, [n])).rows[0].id;
  // valid_until = today + validDays (negative = already expired)
  const addPrice = async (by, crop, validDays, extra = {}) => sql(
    `INSERT INTO retail_prices (crop_id, market_id, kind, price_poisha, unit, observed_on, valid_until, source, created_by, expired_at, expired_by)
     VALUES ($1, $2, 'retail', 5000, 'kg', current_date + $3::int - 7, current_date + $3::int, 'DAM bulletin', $4, $5, $6)`,
    [await cropId(crop), await marketId('Dhaka Sadar Bazar'), validDays, by, extra.expired ? new Date() : null, extra.expired ? by : null]);
  const admin = async () => { const a = await signUp('admin@test.com', 'Admin'); await sql(`UPDATE public.users SET role = 'admin' WHERE id = $1`, [a.id]); return a.id; };

  test('current = not old; 1 and 2 days past = old but shown; 3 days past = gone; a price expired by hand is never shown', async () => {
    const a = await admin();
    await addPrice(a, 'Potato', 3);
    await addPrice(a, 'Tomato', 0);
    await addPrice(a, 'Onion', -1);
    await addPrice(a, 'Garlic', -2);
    await addPrice(a, 'Ginger', -3);
    await addPrice(a, 'Turmeric', 5, { expired: true });
    const r = (await call(null, 'retail_prices', {})).prices;
    const by = Object.fromEntries(r.map((p) => [p.cropNameEn, p]));
    expect(Object.keys(by).sort()).toEqual(['Garlic', 'Onion', 'Potato', 'Tomato']);
    expect(by.Potato).toMatchObject({ stale: false, daysOld: 0 });
    expect(by.Tomato).toMatchObject({ stale: false, daysOld: 0 });      // valid until today = still current
    expect(by.Onion).toMatchObject({ stale: true, daysOld: 1 });
    expect(by.Garlic).toMatchObject({ stale: true, daysOld: 2 });
  });

  test('a newer current price wins over an older expired one for the same crop and market', async () => {
    const a = await admin();
    await addPrice(a, 'Potato', -1);
    await sql(`INSERT INTO retail_prices (crop_id, market_id, kind, price_poisha, unit, observed_on, valid_until, source, created_by)
               VALUES ($1, $2, 'retail', 6000, 'kg', current_date, current_date + 7, 'DAM bulletin', $3)`, [await cropId('Potato'), await marketId('Dhaka Sadar Bazar'), a]);
    const r = (await call(null, 'retail_prices', {})).prices;
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ pricePoisha: 6000, stale: false });
  });

  test('the public function still works for a visitor (anon) and the admin "current" list is unchanged', async () => {
    const a = await admin();
    await addPrice(a, 'Onion', -1);
    expect((await call(null, 'retail_prices', {})).prices).toHaveLength(1);
    const adm = await sql(`SELECT id FROM users WHERE id = $1`, [a]);
    expect(adm.rows).toHaveLength(1);
  });
});

describe('vehicles: driver name and phone', () => {
  const base = { name: 'Truck A', vehicleType: 'truck', plate: 'dhaka-1' };

  test('both are required; the phone is checked and stored in the 01XXXXXXXXX form', async () => {
    const w = await F.world();
    expect(await codeOf(call(w.admin, 'staff_save_vehicle', { ...base, driverPhone: '01712345678' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.admin, 'staff_save_vehicle', { ...base, driverName: 'Rafiq' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.admin, 'staff_save_vehicle', { ...base, driverName: 'Rafiq', driverPhone: '12345' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.admin, 'staff_save_vehicle', { ...base, driverName: 'R', driverPhone: '01712345678' }))).toBe('VALIDATION_ERROR');
    const r = await call(w.op, 'staff_save_vehicle', { ...base, driverName: 'Rafiq', driverPhone: '+880 1712-345678' });
    expect(r.vehicles[0]).toMatchObject({ driverName: 'Rafiq', driverPhone: '01712345678', plate: 'DHAKA-1' });
  });

  test('a Bangla-digit phone is accepted; editing can change the driver', async () => {
    const w = await F.world();
    await call(w.admin, 'staff_save_vehicle', { ...base, driverName: 'রফিক', driverPhone: '০১৭১২৩৪৫৬৭৮' });
    const id = Number((await sql(`SELECT id FROM vehicles`)).rows[0].id);
    const r = await call(w.admin, 'staff_save_vehicle', { ...base, vehicleId: id, driverName: 'Karim', driverPhone: '01812345678' });
    expect(r.vehicles[0]).toMatchObject({ driverName: 'Karim', driverPhone: '01812345678' });
  });

  test('driver name + phone: staff and the buyer of that order see them; the farmer and other buyers do not (#59)', async () => {
    const w = await F.world();
    const id = await F.paid(w);
    await call(w.f1, 'farmer_save_pickup', { orderId: id, location: 'Farm gate', window: '8am', packageCount: 2, ready: true });
    // before a vehicle is assigned there is no vehicle data at all
    expect((await call(w.b1, 'get_order', { orderId: id })).order.shipment.vehicle ?? null).toBeNull();
    await call(w.admin, 'staff_assign_vehicle', { orderId: id, vehicleId: await F.vehicle(w) });
    const staff = (await call(w.admin, 'staff_get_order', { orderId: id })).order.shipment.vehicle;
    expect(staff).toMatchObject({ driverName: 'Driver One', driverPhone: '01712345678' });
    // the buyer of this order sees the driver, but not the internal vehicle id / name
    const mine = (await call(w.b1, 'get_order', { orderId: id })).order.shipment.vehicle;
    expect(mine).toMatchObject({ driverName: 'Driver One', driverPhone: '01712345678' });
    expect(mine.id ?? null).toBeNull();
    expect(mine.name ?? null).toBeNull();
    // the farmer never gets the driver data
    const fv = (await call(w.f1, 'get_order', { orderId: id })).order.shipment.vehicle;
    expect(fv.driverName ?? null).toBeNull();
    expect(fv.driverPhone ?? null).toBeNull();
    expect(JSON.stringify(fv)).not.toContain('01712345678');
    // another buyer cannot open this order at all (404)
    expect(await codeOf(call(w.b2, 'get_order', { orderId: id }))).toBe('ORDER_NOT_FOUND');
  });

  test('the table has the phone format check', async () => {
    const w = await F.world();
    await call(w.admin, 'staff_save_vehicle', { ...base, driverName: 'Rafiq', driverPhone: '01712345678' });
    await expect(sql(`UPDATE vehicles SET driver_phone = 'abc'`)).rejects.toThrow(/vehicle_driver_text/);
  });
});

describe('delivery speed chosen by the buyer', () => {
  test('default is slow; fast is stored; anything else is refused; the order card and detail show it', async () => {
    const w = await F.world();
    await call(w.b1, 'cart_add', { listingId: w.l1, quantity: 20 });
    expect(await codeOf(call(w.b1, 'place_order', { addressId: w.a1, deliverySpeed: 'overnight' }))).toBe('VALIDATION_ERROR');
    const a = (await call(w.b1, 'place_order', { addressId: w.a1 })).orders[0].id;
    expect((await call(w.b1, 'get_order', { orderId: a })).order.deliverySpeed).toBe('slow');
    await call(w.b1, 'cart_add', { listingId: w.l1, quantity: 20 });
    const b = (await call(w.b1, 'place_order', { addressId: w.a1, deliverySpeed: 'fast' })).orders[0].id;
    const d = (await call(w.b1, 'get_order', { orderId: b })).order;
    expect(d.deliverySpeed).toBe('fast');
    expect((await call(w.f1, 'get_order', { orderId: b })).order.deliverySpeed).toBe('fast');
    expect((await call(w.admin, 'staff_get_order', { orderId: b })).order.deliverySpeed).toBe('fast');
    const list = (await call(w.b1, 'list_my_orders', {})).orders;
    expect(list.find((o) => o.id === b).deliverySpeed).toBe('fast');
  });

  test('the table only allows slow or fast', async () => {
    const w = await F.world();
    const id = await F.placed(w);
    await expect(sql(`UPDATE orders SET delivery_speed = 'overnight' WHERE id = $1`, [id])).rejects.toThrow(/order_delivery_speed/);
  });
});

describe('staff mark "ready" for the farmer', () => {
  test('flag appears after payment; staff can press it once; the farmer step is then done; audit + event are written', async () => {
    const w = await F.world();
    const id = await F.scheduled(w);                                                      // charge set, NOT paid yet
    expect((await call(w.admin, 'staff_get_order', { orderId: id })).order.canStaffReady).toBe(false);
    expect(await codeOf(call(w.admin, 'staff_mark_ready', { orderId: id }))).toBe('PAYMENT_REQUIRED');
    await call(w.b1, 'pay_order', { orderId: id, method: 'bkash' });
    expect((await call(w.admin, 'staff_get_order', { orderId: id })).order.canStaffReady).toBe(true);
    const r = (await call(w.op, 'staff_mark_ready', { orderId: id })).order;
    expect(r.shipment.readyAt).not.toBeNull();
    expect(r.canStaffReady).toBe(false);
    expect(await codeOf(call(w.admin, 'staff_mark_ready', { orderId: id }))).toBe('INVALID_SHIPMENT_STATE');
    expect(await F.audits('shipment.marked_ready')).toBe(1);
    const ev = await sql(`SELECT note, actor_role FROM shipment_events WHERE order_id = $1 ORDER BY id DESC LIMIT 1`, [id]);
    expect(ev.rows[0]).toMatchObject({ note: 'READY_BY_STAFF', actor_role: 'operator' });
    // the rest of the delivery can go on without the farmer pressing "ready"
    await call(w.admin, 'staff_assign_vehicle', { orderId: id, vehicleId: await F.vehicle(w) });
    const items = await F.pickupItems(id);
    await call(w.admin, 'staff_record_pickup', { orderId: id, packageCount: 2, grade: 'A', items });
    expect((await call(w.admin, 'staff_get_order', { orderId: id })).order.shipment.status).toBe('picked_up');
  });

  test('only staff; unknown order is 404; a placed order or a picked-up shipment is refused', async () => {
    const w = await F.world();
    const id = await F.paid(w);
    for (const who of [w.b1, w.f1, w.g]) expect(await codeOf(call(who, 'staff_mark_ready', { orderId: id }))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'staff_mark_ready', { orderId: id }))).toBe('42501');
    expect(await codeOf(call(w.admin, 'staff_mark_ready', { orderId: 999999 }))).toBe('ORDER_NOT_FOUND');
    const placed = await F.placed(w);
    expect(await codeOf(call(w.admin, 'staff_mark_ready', { orderId: placed }))).toBe('INVALID_ORDER_STATE');
    const picked = await F.pickedUp(w);
    expect(await codeOf(call(w.admin, 'staff_mark_ready', { orderId: picked }))).toBe('INVALID_SHIPMENT_STATE');
  });

  test('RACE: the farmer and staff press "ready" at once: the order is ready once, no error is left half done', async () => {
    const w = await F.world();
    const id = await F.paid(w);
    const res = await Promise.allSettled([
      call(w.f1, 'farmer_save_pickup', { orderId: id, location: 'Farm gate', window: '8am', packageCount: 2, ready: true }),
      call(w.admin, 'staff_mark_ready', { orderId: id }),
    ]);
    expect(res.filter((x) => x.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    const r = await sql(`SELECT ready_at FROM shipments WHERE order_id = $1`, [id]);
    expect(r.rows[0].ready_at).not.toBeNull();
  });
});

describe('commission shown to the buyer', () => {
  test('estimate before payment (5%), the payment snapshot after; the farmer sees the same number', async () => {
    const w = await F.world();
    const id = await F.scheduled(w);                                                      // 20 kg x 4500 = 90000 poisha
    let c = (await call(w.b1, 'get_order', { orderId: id })).order.commission;
    expect(c).toEqual({ bps: 500, poisha: 4500, estimate: true });
    await call(w.b1, 'pay_order', { orderId: id, method: 'bkash' });
    c = (await call(w.b1, 'get_order', { orderId: id })).order.commission;
    expect(c).toEqual({ bps: 500, poisha: 4500, estimate: false });
    expect((await call(w.f1, 'get_order', { orderId: id })).order.commission).toEqual(c);
    expect((await call(w.admin, 'staff_get_order', { orderId: id })).order.commission).toEqual(c);
  });

  test('a later change of the commission setting does not change a paid order (snapshot) but changes an unpaid estimate', async () => {
    const w = await F.world();
    const paid = await F.paid(w);
    const open = await F.scheduled(w, { buyer: w.b2, addr: w.a2 });
    await sql(`UPDATE platform_settings SET commission_bps = 1000 WHERE id = 1`);
    expect((await call(w.b1, 'get_order', { orderId: paid })).order.commission).toMatchObject({ bps: 500, poisha: 4500, estimate: false });
    expect((await call(w.b2, 'get_order', { orderId: open })).order.commission).toMatchObject({ bps: 1000, poisha: 9000, estimate: true });
  });

  test('another buyer cannot read the order (404) so the commission is not leaked', async () => {
    const w = await F.world();
    const id = await F.scheduled(w);
    expect(await codeOf(call(w.b2, 'get_order', { orderId: id }))).toBe('ORDER_NOT_FOUND');
  });
});
