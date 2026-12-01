// Module 6: cart, orders, farmer accept/reject, buyer cancel, admin view (FR-19 to FR-22).
const { reset, signUp, call, codeOf, sql, rawAs, makeFarmer, makeBuyer, makeListing, makeAddress, close } = require('./helpers');

beforeEach(reset);
afterAll(close);

async function admin(email = 'boss@test.com', role = 'admin') {
  await sql(`INSERT INTO staff_allowlist (email, role) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [email, role]);
  const a = await signUp(email, 'Boss ' + role);
  await call(a, 'me');
  return a;
}
// 2 farmers, 2 buyers, 3 live listings (l1 + l2 of farmer 1, l3 of farmer 2), one address for buyer 1
async function world() {
  const f1 = await makeFarmer('f1@test.com', { name: 'Rahim Farmer' });
  const f2 = await makeFarmer('f2@test.com', { name: 'Salam Farmer' });
  const b1 = await makeBuyer('b1@test.com', { name: 'Karim' });
  const b2 = await makeBuyer('b2@test.com', { name: 'Jamal' });
  const l1 = Number(await makeListing(f1, { qty: 500, min: 10, price: 4500 }));
  const l2 = Number(await makeListing(f1, { qty: 100, min: 5, price: 3000, crop: 'Onion' }));
  const l3 = Number(await makeListing(f2, { qty: 200, min: 10, price: 2000, crop: 'Tomato' }));
  const a1 = await makeAddress(b1);
  const a2 = await makeAddress(b2);
  return { f1, f2, b1, b2, l1, l2, l3, a1, a2 };
}
const add = (b, listingId, quantity) => call(b, 'cart_add', { listingId, quantity });
const place = (b, addressId, extra = {}) => call(b, 'place_order', { addressId, ...extra });
const stock = async (id) => Number((await sql(`SELECT quantity_available AS q FROM listings WHERE id = $1`, [id])).rows[0].q);
const orderRow = async (id) => (await sql(`SELECT * FROM orders WHERE id = $1`, [id])).rows[0];
// one order for b1 with 20 kg of l1
async function oneOrder(w, qty = 20) {
  await add(w.b1, w.l1, qty);
  const r = await place(w.b1, w.a1);
  return r.orders[0].id;
}

describe('cart', () => {
  test('add, add again (adds up), change, remove, total', async () => {
    const w = await world();
    let r = await add(w.b1, w.l1, 20);
    expect(r.cart.lines).toHaveLength(1);
    expect(r.cart.totalPoisha).toBe(90000);                         // 20 kg x 45.00 BDT
    r = await add(w.b1, w.l1, 5);
    expect(Number(r.cart.lines[0].quantity)).toBe(25);
    r = await add(w.b1, w.l3, 10);
    expect(r.cart.count).toBe(2);
    expect(r.cart.totalPoisha).toBe(25 * 4500 + 10 * 2000);
    r = await call(w.b1, 'cart_set', { listingId: w.l1, quantity: 12.5 });
    expect(Number(r.cart.lines.find((l) => l.listingId === w.l1).quantity)).toBe(12.5);
    expect(r.cart.canCheckout).toBe(true);
    r = await call(w.b1, 'cart_remove', { listingId: w.l1 });
    expect(r.cart.count).toBe(1);
    expect((await call(w.b1, 'get_cart')).cart.lines[0].listingId).toBe(w.l3);
  });

  test('every buyer has his own cart', async () => {
    const w = await world();
    await add(w.b1, w.l1, 20);
    expect((await call(w.b2, 'get_cart')).cart.count).toBe(0);
    expect(await codeOf(call(w.b2, 'cart_remove', { listingId: w.l1 }))).toBe('CART_ITEM_NOT_FOUND');
    expect(await codeOf(call(w.b2, 'cart_set', { listingId: w.l1, quantity: 15 }))).toBe('CART_ITEM_NOT_FOUND');
  });

  test.each([
    ['zero', 0], ['negative', -5], ['text', 'abc'], ['4 decimals', '10.1234'], ['huge', '99999999999'], ['missing', undefined],
  ])('quantity %s is rejected', async (_n, q) => {
    const w = await world();
    expect(await codeOf(call(w.b1, 'cart_add', { listingId: w.l1, quantity: q }))).toBe('VALIDATION_ERROR');
  });

  test('stock and minimum purchase are checked', async () => {
    const w = await world();
    expect(await codeOf(add(w.b1, w.l1, 501))).toBe('NOT_ENOUGH_STOCK');
    expect(await codeOf(add(w.b1, w.l1, 9))).toBe('QUANTITY_BELOW_MINIMUM');
    await add(w.b1, w.l1, 400);
    expect(await codeOf(add(w.b1, w.l1, 101))).toBe('NOT_ENOUGH_STOCK');          // 400 + 101 > 500
    expect(await codeOf(call(w.b1, 'cart_set', { listingId: w.l1, quantity: 600 }))).toBe('NOT_ENOUGH_STOCK');
  });

  test('counted units must be whole numbers', async () => {
    const w = await world();
    await sql(`UPDATE listings SET unit = 'piece', unit_weight_kg = NULL WHERE id = $1`, [w.l1]);
    expect(await codeOf(add(w.b1, w.l1, 12.5))).toBe('VALIDATION_ERROR');
    expect((await add(w.b1, w.l1, 12)).cart.count).toBe(1);
  });

  test('negotiable price, upcoming, paused, draft and banned-farmer listings cannot be added', async () => {
    const w = await world();
    const neg = await makeListing(w.f1, { price: null });
    expect(await codeOf(add(w.b1, neg, 20))).toBe('PRICE_NEGOTIABLE');
    const soon = await makeListing(w.f1, { availableFrom: '2099-01-01' });
    expect(await codeOf(add(w.b1, soon, 20))).toBe('NOT_AVAILABLE_YET');
    for (const st of ['paused', 'draft', 'pending_review', 'archived']) {
      const id = await makeListing(w.f1, { status: st });
      expect(await codeOf(add(w.b1, id, 20))).toBe('LISTING_NOT_FOUND');
    }
    await sql(`UPDATE public.users SET status = 'banned' WHERE id = $1`, [w.f2.id]);
    expect(await codeOf(add(w.b1, w.l3, 20))).toBe('LISTING_NOT_FOUND');
    expect(await codeOf(add(w.b1, 999999, 20))).toBe('LISTING_NOT_FOUND');
  });

  test('only approved buyers; farmer, general user, admin and visitor cannot', async () => {
    const w = await world();
    const g = await signUp('g@test.com', 'General');
    const a = await admin();
    for (const who of [w.f1, g, a]) expect(await codeOf(add(who, w.l1, 20))).toBe('FORBIDDEN');
    for (const who of [w.f1, g, a]) expect(await codeOf(call(who, 'get_cart'))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'cart_add', { listingId: w.l1, quantity: 20 }))).toBe('42501');
    expect(await codeOf(call(null, 'get_cart'))).toBe('42501');
  });

  test('suspended buyer: can look and remove, cannot add or change; banned buyer is blocked', async () => {
    const w = await world();
    await add(w.b1, w.l1, 20);
    await sql(`UPDATE public.users SET status = 'suspended' WHERE id = $1`, [w.b1.id]);
    expect(await codeOf(add(w.b1, w.l3, 20))).toBe('ACCOUNT_SUSPENDED');
    expect(await codeOf(call(w.b1, 'cart_set', { listingId: w.l1, quantity: 30 }))).toBe('ACCOUNT_SUSPENDED');
    expect((await call(w.b1, 'get_cart')).cart.count).toBe(1);
    expect((await call(w.b1, 'cart_remove', { listingId: w.l1 })).cart.count).toBe(0);
    await sql(`UPDATE public.users SET status = 'banned' WHERE id = $1`, [w.b1.id]);
    expect(await codeOf(call(w.b1, 'get_cart'))).toBe('ACCOUNT_BANNED');
  });

  test('a line that became unavailable is shown with a problem code and blocks checkout', async () => {
    const w = await world();
    await add(w.b1, w.l1, 20);
    await add(w.b1, w.l3, 10);
    let c = (await call(w.b1, 'get_cart')).cart;
    expect(c.problems).toBe(0);
    await sql(`UPDATE listings SET status = 'paused' WHERE id = $1`, [w.l3]);
    await sql(`UPDATE listings SET quantity_available = 15 WHERE id = $1`, [w.l1]);          // 15 left, cart wants 20
    c = (await call(w.b1, 'get_cart')).cart;
    expect(c.problems).toBe(2);
    expect(c.canCheckout).toBe(false);
    expect(c.lines.find((l) => l.listingId === w.l3).issue).toBe('UNAVAILABLE');
    expect(c.lines.find((l) => l.listingId === w.l1).issue).toBe('LOW_STOCK');
    await sql(`UPDATE listings SET asking_price_poisha = NULL WHERE id = $1`, [w.l1]);
    expect((await call(w.b1, 'get_cart')).cart.lines.find((l) => l.listingId === w.l1).issue).toBe('NO_PRICE');
  });

  test('at most 30 lines, even when 31 clicks arrive at the same moment', async () => {
    const w = await world();
    const ids = [];
    for (let i = 0; i < 31; i++) ids.push(await makeListing(w.f1, { qty: 100, min: 1 }));
    const results = await Promise.allSettled(ids.map((id) => add(w.b1, id, 1)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(30);
    expect(results.filter((r) => r.status === 'rejected').map((r) => r.reason.code)).toEqual(['CART_FULL']);
    expect((await call(w.b1, 'get_cart')).cart.count).toBe(30);
  });
});

describe('placing orders', () => {
  test('one order per farmer, snapshot, stock taken, cart emptied, history written', async () => {
    const w = await world();
    await add(w.b1, w.l1, 20);
    await add(w.b1, w.l2, 10);
    await add(w.b1, w.l3, 30);
    const r = await place(w.b1, w.a1, { note: 'Morning delivery please' });
    expect(r.orders).toHaveLength(2);
    const o1 = r.orders.find((o) => o.farmerId === w.f1.id);
    const o2 = r.orders.find((o) => o.farmerId === w.f2.id);
    expect(o1.subtotalPoisha).toBe(20 * 4500 + 10 * 3000);
    expect(o2.subtotalPoisha).toBe(30 * 2000);
    expect(o1.orderNo).toMatch(/^HX-0000\d\d$/);
    expect(await stock(w.l1)).toBe(480);
    expect(await stock(w.l2)).toBe(90);
    expect(await stock(w.l3)).toBe(170);
    expect((await call(w.b1, 'get_cart')).cart.count).toBe(0);
    const d = (await call(w.b1, 'get_order', { orderId: o1.id })).order;
    expect(d.status).toBe('placed');
    expect(d.items).toHaveLength(2);
    expect(d.buyerNote).toBe('Morning delivery please');
    expect(d.events.map((e) => [e.fromStatus, e.toStatus, e.actorRole])).toEqual([[null, 'placed', 'buyer']]);
  });

  test('the price is a snapshot: later listing changes do not change the order', async () => {
    const w = await world();
    const id = await oneOrder(w, 20);
    await sql(`UPDATE listings SET asking_price_poisha = 9999, description = 'changed' WHERE id = $1`, [w.l1]);
    await sql(`UPDATE crops SET name_en = 'Renamed' WHERE id = (SELECT crop_id FROM listings WHERE id = $1)`, [w.l1]);
    const d = (await call(w.b1, 'get_order', { orderId: id })).order;
    await sql(`UPDATE crops SET name_en = 'Potato' WHERE name_en = 'Renamed'`);                // put the seed name back for the other tests
    expect(d.items[0].unitPricePoisha).toBe(4500);
    expect(d.items[0].lineTotalPoisha).toBe(90000);
    expect(d.items[0].cropNameEn).toBe('Potato');
    expect(d.subtotalPoisha).toBe(90000);
  });

  test('money is rounded to a whole poisha and always matches quantity x price', async () => {
    const w = await world();
    await sql(`UPDATE listings SET asking_price_poisha = 4501, min_purchase_qty = 0.5 WHERE id = $1`, [w.l1]);
    await add(w.b1, w.l1, 2.5);                                      // 2.5 x 4501 = 11252.5 -> 11253
    const r = await place(w.b1, w.a1);
    expect(r.orders[0].subtotalPoisha).toBe(11253);
    const it = (await sql(`SELECT * FROM order_items`)).rows[0];
    expect(Number(it.line_total_poisha)).toBe(11253);
  });

  test('the delivery address is copied (without a phone number) and survives address edits and deletion', async () => {
    const w = await world();
    const id = await oneOrder(w);
    await sql(`UPDATE addresses SET address_line = 'Somewhere else' WHERE id = $1`, [w.a1]);
    let d = (await call(w.b1, 'get_order', { orderId: id })).order;
    expect(d.deliveryLine).toBe('House 5, Road 3');
    expect(d.deliveryDistrictNameEn).toBe('Dhaka');
    expect(d.deliveryUpazilaNameEn).toBe('Savar');
    await sql(`DELETE FROM addresses WHERE id = $1`, [w.a1]);
    d = (await call(w.b1, 'get_order', { orderId: id })).order;
    expect(d.deliveryLine).toBe('House 5, Road 3');
    expect(JSON.stringify(d)).not.toMatch(/0171|@test\.com/);
  });

  test('empty cart, missing address, somebody else\'s address', async () => {
    const w = await world();
    expect(await codeOf(place(w.b1, w.a1))).toBe('CART_EMPTY');
    await add(w.b1, w.l1, 20);
    expect(await codeOf(call(w.b1, 'place_order', {}))).toBe('VALIDATION_ERROR');
    expect(await codeOf(place(w.b1, w.a2))).toBe('ADDRESS_NOT_FOUND');          // b2's address
    expect(await codeOf(place(w.b1, 999999))).toBe('ADDRESS_NOT_FOUND');
    expect(await stock(w.l1)).toBe(500);
    expect((await call(w.b1, 'get_cart')).cart.count).toBe(1);                   // nothing was lost
  });

  test('all or nothing: one bad line stops every order and changes no stock', async () => {
    const w = await world();
    await add(w.b1, w.l1, 20);
    await add(w.b1, w.l3, 30);
    await sql(`UPDATE listings SET quantity_available = 5 WHERE id = $1`, [w.l3]);
    const e = await place(w.b1, w.a1).catch((x) => x);
    expect(e.code).toBe('CART_HAS_PROBLEMS');
    expect(e.status).toBe(409);
    expect(e.details).toEqual([{ listingId: w.l3, issue: 'LOW_STOCK' }]);
    expect((await sql(`SELECT count(*) AS n FROM orders`)).rows[0].n).toBe('0');
    expect(await stock(w.l1)).toBe(500);
    expect((await call(w.b1, 'get_cart')).cart.count).toBe(2);
  });

  test('farmer, general user, admin and visitor cannot place; suspended buyer cannot start a new order', async () => {
    const w = await world();
    const g = await signUp('g@test.com', 'General');
    const a = await admin();
    for (const who of [w.f1, g, a]) expect(await codeOf(place(who, w.a1))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'place_order', { addressId: w.a1 }))).toBe('42501');
    await add(w.b1, w.l1, 20);
    await sql(`UPDATE public.users SET status = 'suspended' WHERE id = $1`, [w.b1.id]);
    expect(await codeOf(place(w.b1, w.a1))).toBe('ACCOUNT_SUSPENDED');
  });

  test('race: two buyers want the same last stock, only one gets it', async () => {
    const w = await world();
    await sql(`UPDATE listings SET quantity_available = 10, min_purchase_qty = 10 WHERE id = $1`, [w.l1]);
    await add(w.b1, w.l1, 10);
    await add(w.b2, w.l1, 10);
    const res = await Promise.allSettled([place(w.b1, w.a1), place(w.b2, w.a2)]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(res.find((r) => r.status === 'rejected').reason.code).toBe('CART_HAS_PROBLEMS');
    expect(await stock(w.l1)).toBe(0);
    expect((await sql(`SELECT count(*) AS n FROM orders`)).rows[0].n).toBe('1');
  });

  test('race: many buyers, stock never goes below zero and equals what is left after the orders', async () => {
    const w = await world();
    const buyers = [w.b1, w.b2];
    for (let i = 3; i <= 6; i++) buyers.push(await makeBuyer(`b${i}@test.com`, { name: 'B' + i }));
    const addrs = [w.a1, w.a2];
    for (let i = 2; i < buyers.length; i++) addrs.push(await makeAddress(buyers[i]));
    await sql(`UPDATE listings SET quantity_available = 100, min_purchase_qty = 10 WHERE id = $1`, [w.l1]);
    for (const b of buyers) await add(b, w.l1, 30);                     // 6 x 30 = 180 wanted, 100 available
    const res = await Promise.allSettled(buyers.map((b, i) => place(b, addrs[i])));
    const ok = res.filter((r) => r.status === 'fulfilled').length;
    expect(ok).toBe(3);                                                  // 3 x 30 = 90 <= 100 < 120
    expect(await stock(w.l1)).toBe(10);
  });

  test('double click: the same buyer placing twice makes one order', async () => {
    const w = await world();
    await add(w.b1, w.l1, 20);
    const res = await Promise.allSettled([place(w.b1, w.a1), place(w.b1, w.a1)]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(res.find((r) => r.status === 'rejected').reason.code).toBe('CART_EMPTY');
    expect(await stock(w.l1)).toBe(480);
  });
});

describe('buyer: my orders, cancel', () => {
  test('list and detail show only my own orders; others get 404', async () => {
    const w = await world();
    const id = await oneOrder(w);
    await add(w.b2, w.l3, 10);
    const o2 = (await place(w.b2, w.a2)).orders[0].id;
    const mine = (await call(w.b1, 'list_my_orders', {})).orders;
    expect(mine.map((o) => o.id)).toEqual([id]);
    expect(mine[0].orderNo).toMatch(/^HX-/);
    expect(mine[0].crops[0].en).toBe('Potato');
    expect(await codeOf(call(w.b1, 'get_order', { orderId: o2 }))).toBe('ORDER_NOT_FOUND');
    expect(await codeOf(call(w.f2, 'get_order', { orderId: id }))).toBe('ORDER_NOT_FOUND');      // another farmer
    expect(await codeOf(call(await admin(), 'get_order', { orderId: id }))).toBe('ORDER_NOT_FOUND');
    expect(await codeOf(call(w.b1, 'get_order', { orderId: 999999 }))).toBe('ORDER_NOT_FOUND');
    expect(await codeOf(call(w.b1, 'get_order', { orderId: 'x' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(null, 'get_order', { orderId: id }))).toBe('42501');
    expect(await codeOf(call(null, 'list_my_orders', {}))).toBe('42501');
    expect(await codeOf(call(w.f1, 'list_my_orders', {}))).toBe('FORBIDDEN');
    expect((await call(w.b1, 'list_my_orders', { status: 'accepted' })).orders).toEqual([]);
    expect(await codeOf(call(w.b1, 'list_my_orders', { status: 'nonsense' }))).toBe('VALIDATION_ERROR');
  });

  test('cancel while placed: stock comes back, history is written', async () => {
    const w = await world();
    const id = await oneOrder(w, 20);
    expect(await stock(w.l1)).toBe(480);
    const d = (await call(w.b1, 'cancel_order', { orderId: id, reason: 'Changed my mind' })).order;
    expect(d.status).toBe('cancelled');
    expect(d.statusReason).toBe('Changed my mind');
    expect(await stock(w.l1)).toBe(500);
    expect(d.events.map((e) => e.toStatus)).toEqual(['placed', 'cancelled']);
    expect(d.canCancel).toBe(false);
  });

  test('cancelling twice, or after the farmer accepted, is refused and returns stock only once', async () => {
    const w = await world();
    const id = await oneOrder(w, 20);
    await call(w.b1, 'cancel_order', { orderId: id });
    expect(await codeOf(call(w.b1, 'cancel_order', { orderId: id }))).toBe('INVALID_ORDER_STATE');
    expect(await stock(w.l1)).toBe(500);
    const id2 = await oneOrder(w, 20);
    await call(w.f1, 'farmer_accept_order', { orderId: id2 });
    expect(await codeOf(call(w.b1, 'cancel_order', { orderId: id2 }))).toBe('INVALID_ORDER_STATE');
    expect(await stock(w.l1)).toBe(480);
  });

  test('only the buyer of the order can cancel it', async () => {
    const w = await world();
    const id = await oneOrder(w);
    expect(await codeOf(call(w.b2, 'cancel_order', { orderId: id }))).toBe('ORDER_NOT_FOUND');
    expect(await codeOf(call(w.f1, 'cancel_order', { orderId: id }))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'cancel_order', { orderId: id }))).toBe('42501');
    expect((await orderRow(id)).status).toBe('placed');
  });

  test('a suspended buyer can still cancel (that finishes old work); a banned buyer cannot', async () => {
    const w = await world();
    const id = await oneOrder(w);
    await sql(`UPDATE public.users SET status = 'suspended' WHERE id = $1`, [w.b1.id]);
    expect((await call(w.b1, 'cancel_order', { orderId: id })).order.status).toBe('cancelled');
    await sql(`UPDATE public.users SET status = 'active' WHERE id = $1`, [w.b1.id]);
    const id2 = await oneOrder(w);
    await sql(`UPDATE public.users SET status = 'banned' WHERE id = $1`, [w.b1.id]);
    expect(await codeOf(call(w.b1, 'cancel_order', { orderId: id2 }))).toBe('ACCOUNT_BANNED');
  });

  test('badge: a status change is "unread" for the buyer until he opens the order', async () => {
    const w = await world();
    const id = await oneOrder(w);
    expect((await call(w.b1, 'orders_unread')).unread).toBe(0);                  // he made it himself
    await call(w.f1, 'farmer_accept_order', { orderId: id });
    expect((await call(w.b1, 'orders_unread')).unread).toBe(1);
    expect((await call(w.b1, 'list_my_orders', {})).orders[0].unseen).toBe(true);
    await call(w.b1, 'get_order', { orderId: id });
    expect((await call(w.b1, 'orders_unread')).unread).toBe(0);
    expect((await call(w.b1, 'list_my_orders', {})).orders[0].unseen).toBe(false);
    await add(w.b1, w.l3, 10);
    expect((await call(w.b1, 'orders_unread')).cart).toBe(1);
  });
});

describe('farmer: received orders, accept, reject', () => {
  test('a farmer sees only his own orders and a waiting-for-answer badge', async () => {
    const w = await world();
    const id = await oneOrder(w);
    await add(w.b1, w.l3, 10);
    await place(w.b1, w.a1);
    const mine = (await call(w.f1, 'list_farmer_orders', {})).orders;
    expect(mine.map((o) => o.id)).toEqual([id]);
    expect(mine[0].needsAction).toBe(true);
    expect(mine[0].buyerName).toBe('Karim Traders');
    expect((await call(w.f2, 'list_farmer_orders', {})).orders).toHaveLength(1);
    expect((await call(w.f1, 'orders_unread')).unread).toBe(1);
    await call(w.f1, 'farmer_accept_order', { orderId: id });
    expect((await call(w.f1, 'orders_unread')).unread).toBe(0);
    expect((await call(w.f1, 'get_order', { orderId: id })).order.canAccept).toBe(false);
    expect(await codeOf(call(w.b1, 'list_farmer_orders', {}))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'list_farmer_orders', {}))).toBe('42501');
  });

  test('accept: status changes, stock stays taken', async () => {
    const w = await world();
    const id = await oneOrder(w, 20);
    const d = (await call(w.f1, 'farmer_accept_order', { orderId: id })).order;
    expect(d.status).toBe('accepted');
    expect(await stock(w.l1)).toBe(480);
    expect(d.events.map((e) => e.toStatus)).toEqual(['placed', 'accepted']);
    expect(await codeOf(call(w.f1, 'farmer_accept_order', { orderId: id }))).toBe('INVALID_ORDER_STATE');
    expect(await codeOf(call(w.f1, 'farmer_reject_order', { orderId: id, reason: 'Too late now' }))).toBe('INVALID_ORDER_STATE');
  });

  test('reject needs a reason, gives stock back, and the buyer can read the reason', async () => {
    const w = await world();
    const id = await oneOrder(w, 20);
    expect(await codeOf(call(w.f1, 'farmer_reject_order', { orderId: id }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(call(w.f1, 'farmer_reject_order', { orderId: id, reason: 'no' }))).toBe('VALIDATION_ERROR');
    const d = (await call(w.f1, 'farmer_reject_order', { orderId: id, reason: 'Crop is not ready yet' })).order;
    expect(d.status).toBe('rejected');
    expect(await stock(w.l1)).toBe(500);
    const seen = (await call(w.b1, 'get_order', { orderId: id })).order;
    expect(seen.statusReason).toBe('Crop is not ready yet');
    expect(await codeOf(call(w.b1, 'cancel_order', { orderId: id }))).toBe('INVALID_ORDER_STATE');
  });

  test('other farmers, buyers and visitors cannot answer an order', async () => {
    const w = await world();
    const id = await oneOrder(w);
    expect(await codeOf(call(w.f2, 'farmer_accept_order', { orderId: id }))).toBe('ORDER_NOT_FOUND');
    expect(await codeOf(call(w.f2, 'farmer_reject_order', { orderId: id, reason: 'not mine' }))).toBe('ORDER_NOT_FOUND');
    expect(await codeOf(call(w.b1, 'farmer_accept_order', { orderId: id }))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'farmer_accept_order', { orderId: id }))).toBe('42501');
    expect((await orderRow(id)).status).toBe('placed');
  });

  test('a suspended farmer can still answer existing orders; a banned one cannot', async () => {
    const w = await world();
    const id = await oneOrder(w);
    await sql(`UPDATE public.users SET status = 'suspended' WHERE id = $1`, [w.f1.id]);
    expect((await call(w.f1, 'farmer_accept_order', { orderId: id })).order.status).toBe('accepted');
    const id2 = await oneOrder(w);
    await sql(`UPDATE public.users SET status = 'banned' WHERE id = $1`, [w.f1.id]);
    expect(await codeOf(call(w.f1, 'farmer_accept_order', { orderId: id2 }))).toBe('ACCOUNT_BANNED');
  });

  test('race: the farmer accepts while the buyer cancels, exactly one wins and stock matches', async () => {
    for (let i = 0; i < 5; i++) {
      await reset();
      const w = await world();
      const id = await oneOrder(w, 20);
      const res = await Promise.allSettled([call(w.f1, 'farmer_accept_order', { orderId: id }), call(w.b1, 'cancel_order', { orderId: id })]);
      expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(res.find((r) => r.status === 'rejected').reason.code).toBe('INVALID_ORDER_STATE');
      const st = (await orderRow(id)).status;
      expect(await stock(w.l1)).toBe(st === 'cancelled' ? 500 : 480);
      expect((await sql(`SELECT count(*) AS n FROM order_events WHERE order_id = $1`, [id])).rows[0].n).toBe('2');
    }
  });

  test('race: reject and cancel at the same moment return the stock only once', async () => {
    const w = await world();
    const id = await oneOrder(w, 20);
    await Promise.allSettled([call(w.f1, 'farmer_reject_order', { orderId: id, reason: 'Sold elsewhere' }), call(w.b1, 'cancel_order', { orderId: id })]);
    expect(await stock(w.l1)).toBe(500);
  });
});

describe('admin', () => {
  test('sees all orders with names, filters, counts and search by number or name', async () => {
    const w = await world();
    const a = await admin();
    const o1 = await oneOrder(w);
    await add(w.b2, w.l3, 10);
    const o2 = (await place(w.b2, w.a2)).orders[0].id;
    await call(w.f2, 'farmer_accept_order', { orderId: o2 });
    let r = await call(a, 'admin_list_orders', {});
    expect(r.orders.map((o) => o.id)).toEqual([o2, o1]);
    expect(r.counts).toEqual({ placed: 1, accepted: 1 });
    expect(r.hasMore).toBe(false);
    expect(r.orders[0]).toMatchObject({ buyerName: 'Jamal Traders', farmerName: 'Salam Farmer', status: 'accepted' });
    expect((await call(a, 'admin_list_orders', { status: 'placed' })).orders.map((o) => o.id)).toEqual([o1]);
    expect((await call(a, 'admin_list_orders', { q: 'HX-000002' })).orders.map((o) => o.id)).toEqual([o2]);
    expect((await call(a, 'admin_list_orders', { q: '1' })).orders.map((o) => o.id)).toEqual([o1]);
    expect((await call(a, 'admin_list_orders', { q: 'karim' })).orders.map((o) => o.id)).toEqual([o1]);
    expect((await call(a, 'admin_list_orders', { q: 'SALAM' })).orders.map((o) => o.id)).toEqual([o2]);
    expect((await call(a, 'admin_list_orders', { q: 'Rahim', status: 'placed' })).orders.map((o) => o.id)).toEqual([o1]);
    expect((await call(a, 'admin_list_orders', { q: 'nobody' })).orders).toEqual([]);
    expect((await call(a, 'admin_list_orders', { q: '%' })).orders).toEqual([]);          // % is not a wildcard for the admin
    expect(await codeOf(call(a, 'admin_list_orders', { status: 'weird' }))).toBe('VALIDATION_ERROR');
  });

  test('paging with beforeId and limit', async () => {
    const w = await world();
    const a = await admin();
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await oneOrder(w, 10));
    const page1 = await call(a, 'admin_list_orders', { limit: 2 });
    expect(page1.orders.map((o) => o.id)).toEqual([ids[4], ids[3]]);
    expect(page1.hasMore).toBe(true);
    const page3 = await call(a, 'admin_list_orders', { limit: 2, beforeId: ids[2] });
    expect(page3.orders.map((o) => o.id)).toEqual([ids[1], ids[0]]);
    expect(page3.hasMore).toBe(false);
  });

  test('detail shows who did what, and never a phone number or e-mail address', async () => {
    const w = await world();
    const a = await admin();
    const id = await oneOrder(w);
    await call(w.f1, 'farmer_accept_order', { orderId: id });
    const d = (await call(a, 'admin_get_order', { orderId: id })).order;
    expect(d.events.map((e) => [e.toStatus, e.actorRole, e.actorName])).toEqual([['placed', 'buyer', 'Karim'], ['accepted', 'farmer', 'Rahim Farmer']]);
    expect(d.canAdminCancel).toBe(true);
    expect(d.canAdminComplete).toBe(false);                                  // Module 7: not paid yet, so it cannot be completed
    await call(w.b1, 'pay_order', { orderId: id, method: 'bkash' });
    expect((await call(a, 'admin_get_order', { orderId: id })).order.canAdminComplete).toBe(true);
    const text = JSON.stringify([d, (await call(a, 'admin_list_orders', {})).orders]);
    expect(text).not.toMatch(/0171\d{7}|@test\.com|storage|document|card/i);
    expect(await codeOf(call(a, 'admin_get_order', { orderId: 999999 }))).toBe('ORDER_NOT_FOUND');
  });

  test('buyers, farmers, general users, operators and visitors cannot use the admin functions', async () => {
    const w = await world();
    const id = await oneOrder(w);
    const g = await signUp('g@test.com', 'General');
    const op = await admin('op@test.com', 'operator');
    for (const who of [w.b1, w.f1, g, op]) {
      expect(await codeOf(call(who, 'admin_list_orders', {}))).toBe('FORBIDDEN');
      expect(await codeOf(call(who, 'admin_get_order', { orderId: id }))).toBe('FORBIDDEN');
      expect(await codeOf(call(who, 'admin_cancel_order', { orderId: id, reason: 'because' }))).toBe('FORBIDDEN');
      expect(await codeOf(call(who, 'admin_complete_order', { orderId: id }))).toBe('FORBIDDEN');
    }
    for (const fn of ['admin_list_orders', 'admin_get_order', 'admin_cancel_order', 'admin_complete_order']) {
      expect(await codeOf(call(null, fn, { orderId: id, reason: 'because' }))).toBe('42501');
    }
    expect((await orderRow(id)).status).toBe('placed');
  });

  test('admin cancel: needs a reason, returns stock, is written to the audit log; works on placed and accepted', async () => {
    const w = await world();
    const a = await admin();
    const id = await oneOrder(w, 20);
    expect(await codeOf(call(a, 'admin_cancel_order', { orderId: id }))).toBe('VALIDATION_ERROR');
    const d = (await call(a, 'admin_cancel_order', { orderId: id, reason: 'Farmer unreachable' })).order;
    expect(d.status).toBe('cancelled');
    expect(await stock(w.l1)).toBe(500);
    const log = (await sql(`SELECT * FROM audit_logs WHERE action = 'order.admin_cancelled'`)).rows;
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ entity_type: 'order', entity_id: String(id), reason: 'Farmer unreachable', actor_id: String(a.id) });
    expect(await codeOf(call(a, 'admin_cancel_order', { orderId: id, reason: 'twice' }))).toBe('INVALID_ORDER_STATE');
    expect(await stock(w.l1)).toBe(500);
    const id2 = await oneOrder(w, 20);
    await call(w.f1, 'farmer_accept_order', { orderId: id2 });
    expect((await call(a, 'admin_cancel_order', { orderId: id2, reason: 'Buyer asked by phone' })).order.status).toBe('cancelled');
    expect(await stock(w.l1)).toBe(500);
  });

  test('admin complete: only accepted orders, audited, cannot be cancelled afterwards', async () => {
    const w = await world();
    const a = await admin();
    const id = await oneOrder(w, 20);
    expect(await codeOf(call(a, 'admin_complete_order', { orderId: id }))).toBe('INVALID_ORDER_STATE');   // still "placed"
    await call(w.f1, 'farmer_accept_order', { orderId: id });
    expect(await codeOf(call(a, 'admin_complete_order', { orderId: id }))).toBe('PAYMENT_REQUIRED');         // Module 7: accepted but not paid
    await call(w.b1, 'pay_order', { orderId: id, method: 'bkash' });
    const d = (await call(a, 'admin_complete_order', { orderId: id })).order;
    expect(d.status).toBe('completed');
    expect((await sql(`SELECT count(*) AS n FROM audit_logs WHERE action = 'order.admin_completed'`)).rows[0].n).toBe('1');
    expect(await codeOf(call(a, 'admin_cancel_order', { orderId: id, reason: 'too late' }))).toBe('INVALID_ORDER_STATE');
    expect(await codeOf(call(a, 'admin_complete_order', { orderId: id }))).toBe('INVALID_ORDER_STATE');
    expect(await stock(w.l1)).toBe(480);
    expect(await codeOf(call(w.b1, 'cancel_order', { orderId: id }))).toBe('INVALID_ORDER_STATE');
  });

  test('race: two admins cancel the same order, stock returns once', async () => {
    const w = await world();
    const a1 = await admin('a1@test.com');
    const a2 = await admin('a2@test.com');
    const id = await oneOrder(w, 20);
    const res = await Promise.allSettled([call(a1, 'admin_cancel_order', { orderId: id, reason: 'first' }), call(a2, 'admin_cancel_order', { orderId: id, reason: 'second' })]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await stock(w.l1)).toBe(500);
  });
});

describe('database rules', () => {
  test('tables are closed to the API roles', async () => {
    const w = await world();
    await oneOrder(w);
    await add(w.b1, w.l3, 10);
    for (const t of ['orders', 'order_items', 'order_events', 'cart_items']) {
      expect(await rawAs(w.b1, `SELECT * FROM public.${t}`)).toEqual([]);
      expect(await rawAs(null, `SELECT * FROM public.${t}`)).toEqual([]);
    }
  });

  test('order history can never be changed or deleted', async () => {
    const w = await world();
    await oneOrder(w);
    await expect(sql(`UPDATE order_events SET reason = 'x'`)).rejects.toThrow(/append-only/);
    await expect(sql(`DELETE FROM order_events`)).rejects.toThrow(/append-only/);
  });

  test('constraints: money, reason, duplicates, quantity', async () => {
    const w = await world();
    const id = await oneOrder(w);
    await expect(sql(`UPDATE orders SET subtotal_poisha = 0 WHERE id = $1`, [id])).rejects.toThrow(/order_subtotal_range/);
    await expect(sql(`UPDATE orders SET status = 'rejected' WHERE id = $1`, [id])).rejects.toThrow(/order_reason_required/);
    await expect(sql(`UPDATE order_items SET line_total_poisha = line_total_poisha + 1`)).rejects.toThrow(/order_item_total/);
    await expect(sql(`UPDATE order_items SET quantity = 0, line_total_poisha = 0`)).rejects.toThrow(/order_item_quantity/);
    await expect(sql(`INSERT INTO order_items (order_id, listing_id, crop_id, crop_name_en, crop_name_bn, unit, pickup_district_id, quantity, unit_price_poisha, line_total_poisha)
                      SELECT order_id, listing_id, crop_id, 'x', 'x', unit, pickup_district_id, 1, 100, 100 FROM order_items`)).rejects.toThrow(/order_item_unique_listing/);
    await expect(sql(`INSERT INTO cart_items (buyer_id, listing_id, quantity) VALUES ($1, $2, 0)`, [w.b1.id, w.l2])).rejects.toThrow(/cart_quantity_range/);
    await add(w.b1, w.l2, 10);
    await expect(sql(`INSERT INTO cart_items (buyer_id, listing_id, quantity) VALUES ($1, $2, 5)`, [w.b1.id, w.l2])).rejects.toThrow(/cart_one_line_per_listing/);
    await expect(sql(`UPDATE listings SET quantity_available = -1 WHERE id = $1`, [w.l1])).rejects.toThrow(/listing_quantity_range/);   // stock can never go negative
  });

  test('an order needs a real farmer and a real buyer profile', async () => {
    const w = await world();
    const g = await signUp('g@test.com', 'General');
    await expect(sql(`INSERT INTO orders (buyer_id, farmer_id, subtotal_poisha, delivery_label, delivery_line, delivery_district_id, delivery_upazila_id)
      VALUES ($1, $2, 100, 'x', 'y', 1, $3)`, [g.id, w.f1.id, w.f1.upazilaId])).rejects.toThrow(/foreign key/);
  });
});
