// Shared fixtures for the Module 8 + 9 tests (delivery.test.js, payouts.test.js).
// Money: l1 = 4500 poisha per kg, 20 kg = 90000 poisha. Default delivery rate 300 poisha per kg, so 20 kg = 6000 poisha of delivery charge.
// Commission 5%: commission 4500, farmer owed 85500 (before any transport deduction).
const { signUp, call, sql, makeFarmer, makeBuyer, makeListing, makeAddress, fakeProofUpload } = require('./helpers');

async function staff(email = 'boss@test.com', role = 'admin') {
  await sql(`INSERT INTO staff_allowlist (email, role) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [email, role]);
  const a = await signUp(email, 'Boss ' + role);
  await call(a, 'me');
  return a;
}
async function world() {
  const f1 = await makeFarmer('f1@test.com', { name: 'Rahim Farmer' });
  const f2 = await makeFarmer('f2@test.com', { name: 'Salam Farmer' });
  const b1 = await makeBuyer('b1@test.com', { name: 'Karim' });
  const b2 = await makeBuyer('b2@test.com', { name: 'Jamal' });
  const l1 = Number(await makeListing(f1, { qty: 5000, min: 10, price: 4500 }));
  const l3 = Number(await makeListing(f2, { qty: 2000, min: 10, price: 2000, crop: 'Tomato' }));
  const a1 = await makeAddress(b1);
  const a2 = await makeAddress(b2);
  const admin = await staff('boss@test.com', 'admin');
  const op = await staff('op@test.com', 'operator');
  const g = await signUp('g@test.com', 'General');
  return { f1, f2, b1, b2, l1, l3, a1, a2, admin, op, g };
}
// today in Dhaka + n days, as yyyy-mm-dd (the database compares pickup dates with the Dhaka date)
async function day(n = 0) {
  return (await sql(`SELECT ((now() AT TIME ZONE 'Asia/Dhaka')::date + $1::int)::text AS d`, [n])).rows[0].d;
}
async function placed(w, qty = 20, buyer = w.b1, addr = w.a1) {
  await call(buyer, 'cart_add', { listingId: w.l1, quantity: qty });
  return (await call(buyer, 'place_order', { addressId: addr })).orders[0].id;
}
async function accepted(w, qty = 20, buyer = w.b1, addr = w.a1) {
  const id = await placed(w, qty, buyer, addr);
  await call(w.f1, 'farmer_accept_order', { orderId: id });
  return id;
}
// staff confirm the delivery charge (omit chargePoisha = take the suggestion) and the dates
async function scheduled(w, o = {}) {
  const id = await accepted(w, o.qty ?? 20, o.buyer ?? w.b1, o.addr ?? w.a1);
  const arg = { orderId: id, pickupDate: await day(1), deliveryDate: await day(2) };
  if (o.charge !== undefined) arg.chargePoisha = o.charge;
  await call(w.admin, 'staff_set_delivery', arg);
  return id;
}
async function paid(w, o = {}) {
  const id = await scheduled(w, o);
  await call(o.buyer ?? w.b1, 'pay_order', { orderId: id, method: 'bkash' });
  return id;
}
async function vehicle(w, name = 'Truck 1') {
  await call(w.admin, 'staff_save_vehicle', { name, vehicleType: 'truck', plate: 'DHAKA-11-' + Math.floor(Math.random() * 9000 + 1000), driverName: 'Driver One', driverPhone: '01712345678' });
  return Number((await sql(`SELECT max(id) AS id FROM vehicles`)).rows[0].id);   // the function returns the whole list
}
// paid -> farmer ready -> vehicle -> pickup (full quantity unless `actual` is given: factor of the ordered quantity)
async function pickedUp(w, o = {}) {
  const id = await paid(w, o);
  await call(w.f1, 'farmer_save_pickup', { orderId: id, location: 'Farm gate, Savar', window: '8am - 10am', packageCount: 4, ready: true });
  await call(w.admin, 'staff_assign_vehicle', { orderId: id, vehicleId: await vehicle(w) });
  await call(w.op, 'staff_record_pickup', { orderId: id, packageCount: 4, grade: 'A', items: await pickupItems(id, o.factor ?? 1) });
  return id;
}
async function pickupItems(orderId, factor = 1) {
  const rows = (await sql(`SELECT id, quantity FROM order_items WHERE order_id = $1 ORDER BY id`, [orderId])).rows;
  return rows.map((r) => ({ orderItemId: Number(r.id), actualQuantity: String(Number(r.quantity) * factor) }));
}
async function delivered(w, o = {}) {
  const id = await pickedUp(w, o);
  await call(w.op, 'staff_update_shipment', { orderId: id, status: 'in_transit' });
  await call(w.op, 'staff_update_shipment', { orderId: id, status: 'delivered', recipientName: 'Karim' });
  return id;
}
// buyer accepts -> order completed, payout pending
async function completed(w, o = {}) {
  const id = await delivered(w, o);
  await call(o.buyer ?? w.b1, 'buyer_accept_delivery', { orderId: id });
  return id;
}
const row = async (q, params) => (await sql(q, params)).rows[0];
const payOf = (orderId) => row(`SELECT * FROM payments WHERE order_id = $1 AND status IN ('paid', 'refunded')`, [orderId]);
const payoutOf = (orderId) => row(`SELECT * FROM payouts WHERE order_id = $1 AND status <> 'reversed'`, [orderId]);
const audits = async (action) => Number((await sql(`SELECT count(*) AS n FROM audit_logs WHERE action = $1`, [action])).rows[0].n);

module.exports = { staff, world, day, placed, accepted, scheduled, paid, vehicle, pickedUp, pickupItems, delivered, completed, row, payOf, payoutOf, audits, fakeProofUpload };
