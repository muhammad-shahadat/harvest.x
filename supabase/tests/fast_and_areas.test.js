// Migration 018 (DECISIONS #56, #57): fast delivery extra charge, newest listings first, city areas.
const { reset, call, codeOf, sql, makeFarmer, makeListing, close } = require('./helpers');
const F = require('./fixtures');

beforeEach(reset);
afterAll(close);

describe('fast delivery costs extra', () => {
  const place = async (w, speed) => {
    await call(w.b1, 'cart_add', { listingId: w.l1, quantity: 20 });
    const id = (await call(w.b1, 'place_order', { addressId: w.a1, deliverySpeed: speed })).orders[0].id;
    await call(w.f1, 'farmer_accept_order', { orderId: id });
    return id;
  };
  const suggested = async (w, id) => (await call(w.admin, 'staff_get_order', { orderId: id })).order.suggestedChargePoisha;

  test('slow = route charge (20 kg x 300 = 6000); fast = the same + the default extra 5000', async () => {
    const w = await F.world();
    expect(await suggested(w, await place(w, 'slow'))).toBe(6000);
    expect(await suggested(w, await place(w, 'fast'))).toBe(11000);
  });

  test('staff confirm without a charge: the suggestion (with the extra) becomes the delivery charge', async () => {
    const w = await F.world();
    const id = await place(w, 'fast');
    await call(w.admin, 'staff_set_delivery', { orderId: id, pickupDate: await F.day(1), deliveryDate: await F.day(1) });
    expect(Number((await sql(`SELECT delivery_charge_poisha FROM orders WHERE id = $1`, [id])).rows[0].delivery_charge_poisha)).toBe(11000);
  });

  test('admin changes the extra; it is audited and used from then on; 0 means free', async () => {
    const w = await F.world();
    const r = await call(w.admin, 'admin_set_delivery_settings', { fastExtraPoisha: 8000 });
    expect(r.settings.fastExtraPoisha).toBe(8000);
    expect((await call(w.admin, 'admin_get_settings')).settings).toMatchObject({ fastExtraPoisha: 8000, defaultRatePoisha: 300 });
    expect(await suggested(w, await place(w, 'fast'))).toBe(14000);
    await call(w.admin, 'admin_set_delivery_settings', { fastExtraPoisha: 0 });
    expect(await suggested(w, await place(w, 'fast'))).toBe(6000);
    const a = (await sql(`SELECT metadata FROM audit_logs WHERE action = 'settings.delivery_changed' ORDER BY id`)).rows;
    expect(a).toHaveLength(2);
    expect(a[0].metadata).toMatchObject({ fromFastExtra: 5000, toFastExtra: 8000 });
  });

  test('only the admin changes it; bad numbers are refused; the DB constraint holds', async () => {
    const w = await F.world();
    expect(await codeOf(call(w.op, 'admin_set_delivery_settings', { fastExtraPoisha: 100 }))).toBe('FORBIDDEN');
    expect(await codeOf(call(w.b1, 'admin_set_delivery_settings', { fastExtraPoisha: 100 }))).toBe('FORBIDDEN');
    expect(await codeOf(call(w.admin, 'admin_set_delivery_settings', { fastExtraPoisha: -1 }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.admin, 'admin_set_delivery_settings', { fastExtraPoisha: 'x' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.admin, 'admin_set_delivery_settings', {}))).toBe('VALIDATION_ERROR');
    await expect(sql(`UPDATE platform_settings SET fast_extra_poisha = -5`)).rejects.toThrow(/ps_fast_extra/);
  });

  test('the buyer sees the extra in the cart before ordering', async () => {
    const w = await F.world();
    await call(w.b1, 'cart_add', { listingId: w.l1, quantity: 20 });
    expect((await call(w.b1, 'get_cart')).cart.fastExtraPoisha).toBe(5000);
    await call(w.admin, 'admin_set_delivery_settings', { fastExtraPoisha: 7000 });
    expect((await call(w.b1, 'get_cart')).cart.fastExtraPoisha).toBe(7000);
  });
});

describe('admin listing queue: newest first', () => {
  test('pending listings: the latest submission is on top; pending still before the rest', async () => {
    const f = await makeFarmer('f@test.com');
    const a = await F.staff('boss@test.com', 'admin');
    const old = await makeListing(f, { status: 'pending_review' });
    const mid = await makeListing(f, { status: 'pending_review', crop: 'Tomato' });
    const fresh = await makeListing(f, { status: 'pending_review', crop: 'Onion' });
    const draft = await makeListing(f, { status: 'draft', crop: 'Garlic' });
    await sql(`UPDATE listings SET submitted_at = now() - interval '3 days' WHERE id = $1`, [old]);
    await sql(`UPDATE listings SET submitted_at = now() - interval '1 days' WHERE id = $1`, [mid]);
    await sql(`UPDATE listings SET submitted_at = now() WHERE id = $1`, [fresh]);
    const ids = (await call(a, 'admin_list_listings', {})).listings.map((r) => Number(r.id));
    expect(ids.slice(0, 3)).toEqual([Number(fresh), Number(mid), Number(old)]);
    expect(ids[3]).toBe(Number(draft));
  });
});

describe('city areas for the big cities', () => {
  const areas = async (d) => (await call(null, 'list_upazilas', { districtId: Number((await sql(`SELECT id FROM districts WHERE name_en = $1`, [d])).rows[0].id) })).upazilas.map((u) => u.nameEn);

  test('Dhaka keeps its rural upazilas and gets the city thanas', async () => {
    const a = await areas('Dhaka');
    expect(a).toEqual(expect.arrayContaining(['Savar', 'Dhamrai', 'Mirpur', 'Gulshan', 'Uttara', 'Dhanmondi', 'Mohammadpur', 'Motijheel']));
    expect(new Set(a).size).toBe(a.length);
  });

  test.each(['Chattogram', 'Khulna', 'Rajshahi', 'Sylhet', 'Barishal', 'Gazipur', 'Narayanganj', 'Cumilla'])('%s has city areas next to the old ones', async (d) => {
    const before = (await sql(`SELECT count(*)::int AS n FROM upazilas u JOIN districts d ON d.id = u.district_id WHERE d.name_en = $1`, [d])).rows[0].n;
    expect(before).toBeGreaterThan(5);
    expect((await areas(d)).length).toBe(before);
  });

  test('every district still has at least one upazila and every one has a Bangla name', async () => {
    expect((await sql(`SELECT count(*)::int AS n FROM districts d WHERE NOT EXISTS (SELECT 1 FROM upazilas u WHERE u.district_id = d.id)`)).rows[0].n).toBe(0);
    expect((await sql(`SELECT count(*)::int AS n FROM upazilas WHERE name_bn !~ '[ঀ-৿]'`)).rows[0].n).toBe(0);
  });

  test('a buyer can save a delivery address in a city thana (district and upazila must match)', async () => {
    const b = await require('./helpers').makeBuyer('b@test.com');
    const up = (await sql(`SELECT u.id, u.district_id FROM upazilas u JOIN districts d ON d.id = u.district_id WHERE d.name_en = 'Dhaka' AND u.name_en = 'Gulshan'`)).rows[0];
    const r = await call(b, 'create_address', { label: 'Office', addressLine: 'Road 11, Block C', districtId: Number(up.district_id), upazilaId: Number(up.id) });
    expect(JSON.stringify(r)).toMatch(/Gulshan|গুলশান/);
  });
});
