// Module 7: demo payment, receipt, refunds, commission (FR-23 to FR-25).
// Money used below: l1 costs 4500 poisha per kg, so 20 kg = 90000 poisha. At 5% commission: commission 4500, farmer net 85500.
const { reset, signUp, call, codeOf, sql, rawAs, makeFarmer, makeBuyer, makeListing, makeAddress, close } = require('./helpers');

beforeEach(reset);
afterAll(close);

async function admin(email = 'boss@test.com', role = 'admin') {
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
  return { f1, f2, b1, b2, l1, l3, a1, a2 };
}
// a PLACED order of b1 (20 kg of l1 = 90000 poisha), and an ACCEPTED one
async function placedOrder(w, qty = 20, buyer = w.b1, addr = w.a1) {
  await call(buyer, 'cart_add', { listingId: w.l1, quantity: qty });
  return (await call(buyer, 'place_order', { addressId: addr })).orders[0].id;
}
async function acceptedOrder(w, qty = 20, buyer = w.b1, addr = w.a1) {
  const id = await placedOrder(w, qty, buyer, addr);
  await call(w.f1, 'farmer_accept_order', { orderId: id });
  return id;
}
const pay = (b, orderId, extra = {}) => call(b, 'pay_order', { orderId, method: 'bkash', ...extra });
const payRows = async (orderId) => (await sql(`SELECT * FROM payments WHERE order_id = $1 ORDER BY id`, [orderId])).rows;
const stock = async (id) => Number((await sql(`SELECT quantity_available AS q FROM listings WHERE id = $1`, [id])).rows[0].q);
const refundSum = async (paymentId) => Number((await sql(`SELECT coalesce(sum(amount_poisha), 0) AS s FROM refunds WHERE payment_id = $1`, [paymentId])).rows[0].s);
const audits = async (action) => Number((await sql(`SELECT count(*) AS n FROM audit_logs WHERE action = $1`, [action])).rows[0].n);
// a payment row written straight into the table (to test the database rules and the "pending" case)
const insertPay = (oid, bid, o = {}) => sql(
  `INSERT INTO payments (order_id, buyer_id, method, status, product_poisha, amount_poisha, commission_bps, commission_poisha, farmer_net_poisha, refunded_poisha, paid_at, idempotency_key)
   VALUES ($1,$2,'card',$3,90000,90000,$4,$5,85500,$6,$7,$8) RETURNING id`,
  [oid, bid, o.status || 'pending', o.bps ?? 500, o.commission ?? 4500, o.refunded ?? 0, o.paidAt ?? null, o.key ?? null]);

describe('pay_order', () => {
  test('buyer pays an accepted order: paid, amounts and snapshot are right, audited, order shows the status', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    const before = (await call(w.b1, 'get_order', { orderId: id })).order;
    expect(before.canPay).toBe(true);
    expect(before.paymentStatus).toBeNull();
    const r = await pay(w.b1, id, { method: 'nagad' });
    expect(r.payment).toMatchObject({ status: 'paid', method: 'nagad', amountPoisha: 90000, productPoisha: 90000, platformFeePoisha: 0, refundedPoisha: 0 });
    expect(r.payment.reference).toMatch(/^MOCK-/);
    expect(r.payment.paidAt).toBeTruthy();
    expect(r.replayed).toBe(false);
    expect(r.order).toMatchObject({ paymentStatus: 'paid', canPay: false, status: 'accepted' });
    const row = (await payRows(id))[0];
    expect(row).toMatchObject({ status: 'paid', commission_bps: 500 });
    expect([row.commission_poisha, row.farmer_net_poisha, row.amount_poisha].map(Number)).toEqual([4500, 85500, 90000]);
    expect(await audits('payment.paid')).toBe(1);
    // the order list shows it too
    const list = (await call(w.b1, 'list_my_orders', {})).orders;
    expect(list[0].paymentStatus).toBe('paid');
  });

  test('only an ACCEPTED order can be paid (placed, rejected, cancelled cannot)', async () => {
    const w = await world();
    const placed = await placedOrder(w);
    expect(await codeOf(pay(w.b1, placed))).toBe('INVALID_ORDER_STATE');
    const rejected = await placedOrder(w);
    await call(w.f1, 'farmer_reject_order', { orderId: rejected, reason: 'No stock today' });
    expect(await codeOf(pay(w.b1, rejected))).toBe('INVALID_ORDER_STATE');
    const cancelled = await placedOrder(w);
    await call(w.b1, 'cancel_order', { orderId: cancelled });
    expect(await codeOf(pay(w.b1, cancelled))).toBe('INVALID_ORDER_STATE');
    expect((await sql(`SELECT count(*) AS n FROM payments`)).rows[0].n).toBe('0');
  });

  test('only the buyer of the order: other buyer gets 404, farmer / admin / general user are forbidden, visitor is blocked', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    const g = await signUp('g@test.com', 'General');
    const a = await admin();
    expect(await codeOf(pay(w.b2, id))).toBe('ORDER_NOT_FOUND');
    for (const who of [w.f1, g, a]) expect(await codeOf(pay(who, id))).toBe('FORBIDDEN');
    expect(await codeOf(pay(null, id))).toBe('42501');
    expect(await codeOf(pay(w.b1, 999999))).toBe('ORDER_NOT_FOUND');
    expect(await payRows(id)).toHaveLength(0);
  });

  test('input is validated', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    for (const bad of [{ method: undefined }, { method: 'paypal' }, { method: 5 }, { idempotencyKey: 'short' }, { idempotencyKey: 'x'.repeat(65) }, { simulateFailure: 'yes' }]) {
      expect(await codeOf(call(w.b1, 'pay_order', { orderId: id, method: 'bkash', ...bad }))).toBe('VALIDATION_ERROR');
    }
    expect(await codeOf(call(w.b1, 'pay_order', { method: 'bkash' }))).toBe('VALIDATION_ERROR');
    expect(await payRows(id)).toHaveLength(0);
  });

  test('card or phone numbers sent by mistake are ignored, never stored', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    await pay(w.b1, id, { method: 'card', cardNumber: '4111111111111111', phone: '01712345678', pin: '1234' });
    const text = JSON.stringify((await sql(`SELECT * FROM payments`)).rows);
    expect(text).not.toMatch(/4111111111111111|01712345678|1234/);
  });

  test('failed demo payment: status failed, order can be paid again, failed attempt is kept', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    const r = await pay(w.b1, id, { simulateFailure: true });
    expect(r.payment).toMatchObject({ status: 'failed', failedReason: 'DEMO_DECLINED' });
    expect(r.order).toMatchObject({ paymentStatus: 'failed', canPay: true });
    expect(await audits('payment.paid')).toBe(0);
    const ok = await pay(w.b1, id, { method: 'card' });
    expect(ok.payment.status).toBe('paid');
    const rows = await payRows(id);
    expect(rows.map((x) => x.status)).toEqual(['failed', 'paid']);
    expect(rows[0].reference).not.toBe(rows[1].reference);
    // after a successful payment the order shows "paid", not the old failure
    expect((await call(w.b1, 'get_order', { orderId: id })).order.paymentStatus).toBe('paid');
  });

  test('several failed attempts are fine, then one success', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    for (let i = 0; i < 3; i++) expect((await pay(w.b1, id, { simulateFailure: true })).payment.status).toBe('failed');
    expect((await pay(w.b1, id)).payment.status).toBe('paid');
    expect((await payRows(id)).map((x) => x.status)).toEqual(['failed', 'failed', 'failed', 'paid']);
  });

  test('a paid order cannot be paid twice', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    await pay(w.b1, id);
    expect(await codeOf(pay(w.b1, id))).toBe('ORDER_ALREADY_PAID');
    expect(await codeOf(pay(w.b1, id, { method: 'card', idempotencyKey: 'another-key-123' }))).toBe('ORDER_ALREADY_PAID');
    expect(await payRows(id)).toHaveLength(1);
  });

  test('same idempotency key = same answer, nothing new (double click)', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    const key = 'click-0001-abcdef';
    const r1 = await pay(w.b1, id, { idempotencyKey: key });
    const r2 = await pay(w.b1, id, { idempotencyKey: key });
    expect(r2.replayed).toBe(true);
    expect(r2.payment.id).toBe(r1.payment.id);
    expect(r2.payment.reference).toBe(r1.payment.reference);
    expect(await payRows(id)).toHaveLength(1);
    expect(await audits('payment.paid')).toBe(1);
  });

  test('a failed answer is replayed for the same key; a new key is a new attempt', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    const r1 = await pay(w.b1, id, { idempotencyKey: 'attempt-1-abcdef', simulateFailure: true });
    const r2 = await pay(w.b1, id, { idempotencyKey: 'attempt-1-abcdef' });             // same key: replay of the failure
    expect(r2.replayed).toBe(true);
    expect(r2.payment).toMatchObject({ id: r1.payment.id, status: 'failed' });
    expect(await payRows(id)).toHaveLength(1);
    const r3 = await pay(w.b1, id, { idempotencyKey: 'attempt-2-abcdef' });             // new key: new attempt
    expect(r3.payment.status).toBe('paid');
    expect(r3.payment.id).not.toBe(r1.payment.id);
  });

  test('RACE: 6 clicks at once without a key: exactly one payment is paid, the others get ORDER_ALREADY_PAID', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    const res = await Promise.allSettled(Array.from({ length: 6 }, () => pay(w.b1, id)));
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(res.filter((x) => x.status === 'rejected').map((x) => x.reason.code)).toEqual(Array(5).fill('ORDER_ALREADY_PAID'));
    const rows = await payRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('paid');
    expect(await audits('payment.paid')).toBe(1);
  });

  test('RACE: 6 clicks at once with the same key: all get the same payment, one row', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    const res = await Promise.all(Array.from({ length: 6 }, () => pay(w.b1, id, { idempotencyKey: 'same-key-abcdef01' })));
    expect(new Set(res.map((x) => x.payment.id)).size).toBe(1);
    expect(res.filter((x) => x.replayed === false)).toHaveLength(1);
    expect(await payRows(id)).toHaveLength(1);
  });

  test('RACE: two tabs with different methods and keys: one wins', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    const res = await Promise.allSettled([
      pay(w.b1, id, { method: 'bkash', idempotencyKey: 'tab-one-abcdef01' }),
      pay(w.b1, id, { method: 'nagad', idempotencyKey: 'tab-two-abcdef01' })]);
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect((await payRows(id)).filter((x) => x.status === 'paid')).toHaveLength(1);
  });

  test('RACE: pay and admin cancel at the same moment never leave a paid cancelled order without a refund', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    await Promise.allSettled([pay(w.b1, id), call(a, 'admin_cancel_order', { orderId: id, reason: 'Farmer cannot deliver' })]);
    const order = (await sql(`SELECT status FROM orders WHERE id = $1`, [id])).rows[0];
    const rows = await payRows(id);
    expect(order.status).toBe('cancelled');
    for (const p of rows) expect(['failed', 'refunded']).toContain(p.status);        // nothing is left "paid" on a cancelled order
    for (const p of rows) expect(Number(p.refunded_poisha)).toBe(p.status === 'refunded' ? Number(p.amount_poisha) : 0);
  });

  test('a pending payment is reused, never doubled (FR-24c), and keeps its commission snapshot', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    const first = (await insertPay(id, w.b1.id, { status: 'pending' })).rows[0].id;
    await call(a, 'admin_set_commission', { commissionPercent: '10' });
    const detail = (await call(w.b1, 'get_order', { orderId: id })).order;
    expect(detail).toMatchObject({ paymentStatus: 'pending', canPay: true });
    const r = await pay(w.b1, id, { method: 'nagad' });
    expect(r.payment.id).toBe(Number(first));
    expect(r.payment).toMatchObject({ status: 'paid', method: 'nagad' });
    const rows = await payRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].commission_bps).toBe(500);                                        // the snapshot of the pending row stays
  });

  test('the commission snapshot: a new percentage only affects new payments', async () => {
    const w = await world();
    const a = await admin();
    const id1 = await acceptedOrder(w, 20);
    await pay(w.b1, id1);
    await call(a, 'admin_set_commission', { commissionPercent: '12.5' });
    const id2 = await acceptedOrder(w, 20);
    await pay(w.b1, id2);
    await call(a, 'admin_set_commission', { commissionPercent: '0' });
    const id3 = await acceptedOrder(w, 20);
    await pay(w.b1, id3);
    const rows = (await sql(`SELECT commission_bps, commission_poisha, farmer_net_poisha FROM payments ORDER BY id`)).rows.map((x) => [x.commission_bps, Number(x.commission_poisha), Number(x.farmer_net_poisha)]);
    expect(rows).toEqual([[500, 4500, 85500], [1250, 11250, 78750], [0, 0, 90000]]);
  });

  test('commission is rounded to a whole poisha', async () => {
    const w = await world();
    const a = await admin();
    await call(a, 'admin_set_commission', { commissionPercent: '3.33' });
    await call(w.b1, 'cart_add', { listingId: w.l1, quantity: 10.333 });                // 10.333 x 4500 = 46498.5 -> 46499 (round half up)
    const id = (await call(w.b1, 'place_order', { addressId: w.a1 })).orders[0].id;
    await call(w.f1, 'farmer_accept_order', { orderId: id });
    const r = (await pay(w.b1, id)).payment;
    const row = (await payRows(id))[0];
    expect(Number(row.amount_poisha)).toBe(r.amountPoisha);
    expect(Number(row.commission_poisha) + Number(row.farmer_net_poisha)).toBe(Number(row.product_poisha));
    expect(Number(row.commission_poisha)).toBe(Math.round(Number(row.product_poisha) * 333 / 10000));
  });

  test('a suspended buyer can still pay an order that is already accepted; a banned buyer cannot', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    await sql(`UPDATE public.users SET status = 'suspended' WHERE id = $1`, [w.b1.id]);
    expect((await pay(w.b1, id)).payment.status).toBe('paid');
    const id2 = await acceptedOrder(w, 10, w.b2, w.a2);
    await sql(`UPDATE public.users SET status = 'banned' WHERE id = $1`, [w.b2.id]);
    expect(await codeOf(pay(w.b2, id2))).toBe('ACCOUNT_BANNED');
  });

  test('the provider answer is only trusted when order reference, amount and currency match (FR-24a)', async () => {
    const ok = { orderRef: 'HX-000001', amount: 90000, currency: 'BDT' };
    const check = async (g, ref = 'HX-000001', amount = 90000) =>
      (await sql(`SELECT private.gateway_matches($1::jsonb, $2, $3) AS ok`, [JSON.stringify(g), ref, amount])).rows[0].ok;
    expect(await check(ok)).toBe(true);
    expect(await check({ ...ok, orderRef: 'HX-000002' })).toBe(false);
    expect(await check({ ...ok, amount: 90001 })).toBe(false);
    expect(await check({ ...ok, currency: 'USD' })).toBe(false);
    expect(await check({ orderRef: 'HX-000001' })).toBe(false);
    expect(await check({})).toBe(false);
  });

  test('the payment tables are closed: nobody can read or write them through the API roles', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    await pay(w.b1, id);
    for (const t of ['payments', 'refunds', 'platform_settings']) {
      expect(await rawAs(w.b1, `SELECT * FROM public.${t}`)).toEqual([]);
      expect(await rawAs(null, `SELECT * FROM public.${t}`)).toEqual([]);
    }
    await expect(rawAs(w.b1, `UPDATE public.platform_settings SET commission_bps = 0`)).resolves.toEqual([]);
    expect((await sql(`SELECT commission_bps FROM platform_settings`)).rows[0].commission_bps).toBe(500);
  });
});

describe('database rules (constraints)', () => {
  test('one live payment per order; failed ones do not count', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    await insertPay(id, w.b1.id, { status: 'failed' });
    await insertPay(id, w.b1.id, { status: 'failed' });
    await insertPay(id, w.b1.id, { status: 'paid', paidAt: new Date() });
    await expect(insertPay(id, w.b1.id, { status: 'pending' })).rejects.toMatchObject({ code: '23505' });
    await expect(insertPay(id, w.b1.id, { status: 'paid', paidAt: new Date() })).rejects.toMatchObject({ code: '23505' });
  });

  test('refunded can never be more than the amount; status and refunded amount must agree', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    await expect(insertPay(id, w.b1.id, { status: 'paid', paidAt: new Date(), refunded: 90001 })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPay(id, w.b1.id, { status: 'paid', paidAt: new Date(), refunded: 90000 })).rejects.toMatchObject({ code: '23514' });   // fully refunded must say "refunded"
    await expect(insertPay(id, w.b1.id, { status: 'refunded', paidAt: new Date(), refunded: 100 })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPay(id, w.b1.id, { status: 'pending', refunded: 100 })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPay(id, w.b1.id, { status: 'paid', refunded: 0 })).rejects.toMatchObject({ code: '23514' });                            // paid needs paid_at
    await expect(insertPay(id, w.b1.id, { status: 'pending', paidAt: new Date() })).rejects.toMatchObject({ code: '23514' });
    await insertPay(id, w.b1.id, { status: 'refunded', paidAt: new Date(), refunded: 90000 });
  });

  test('commission and farmer net must be consistent with the amount', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    await expect(insertPay(id, w.b1.id, { commission: 4000 })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPay(id, w.b1.id, { bps: 5001, commission: 45009 })).rejects.toMatchObject({ code: '23514' });
    await expect(sql(`UPDATE platform_settings SET commission_bps = 5001`)).rejects.toMatchObject({ code: '23514' });
    await expect(sql(`UPDATE platform_settings SET commission_bps = -1`)).rejects.toMatchObject({ code: '23514' });
    await expect(sql(`INSERT INTO platform_settings (id) VALUES (2)`)).rejects.toMatchObject({ code: '23514' });
  });

  test('refund rows cannot be changed or deleted', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    const p = (await pay(w.b1, id)).payment;
    await call(a, 'admin_refund', { paymentId: p.id, amountPoisha: 1000, reason: 'Damaged crates' });
    await expect(sql(`UPDATE refunds SET amount_poisha = 1`)).rejects.toThrow(/append-only/);
    await expect(sql(`DELETE FROM refunds`)).rejects.toThrow(/append-only/);
  });
});

describe('what each person sees on an order', () => {
  test('farmer sees what he will receive after commission (estimate first, then the real snapshot); buyer never sees commission', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    let fd = (await call(w.f1, 'get_order', { orderId: id })).order;
    expect(fd.farmerMoney).toEqual({ commissionBps: 500, commissionPoisha: 4500, netPoisha: 85500, paid: false });
    // the admin changes the commission: the estimate follows, because nothing is paid yet
    await call(a, 'admin_set_commission', { commissionPercent: '10' });
    fd = (await call(w.f1, 'get_order', { orderId: id })).order;
    expect(fd.farmerMoney).toEqual({ commissionBps: 1000, commissionPoisha: 9000, netPoisha: 81000, paid: false });
    await call(a, 'admin_set_commission', { commissionPercent: '5' });
    await pay(w.b1, id);
    await call(a, 'admin_set_commission', { commissionPercent: '20' });                // too late for this order: the snapshot counts
    fd = (await call(w.f1, 'get_order', { orderId: id })).order;
    expect(fd.farmerMoney).toEqual({ commissionBps: 500, commissionPoisha: 4500, netPoisha: 85500, paid: true });
    expect(fd.paymentStatus).toBe('paid');
    // buyer: payment amounts, but no commission / farmer money
    const bd = (await call(w.b1, 'get_order', { orderId: id })).order;
    expect(bd.farmerMoney).toBeNull();
    expect(JSON.stringify(bd)).not.toMatch(/commission|farmerNet|farmerOwed/i);
    expect(bd.payment.amountPoisha).toBe(90000);
  });

  test('farmer does not see how the buyer paid; farmerMoney only on accepted / completed orders', async () => {
    const w = await world();
    const id = await placedOrder(w);
    expect((await call(w.f1, 'get_order', { orderId: id })).order.farmerMoney).toBeNull();          // still "placed"
    await call(w.f1, 'farmer_accept_order', { orderId: id });
    await pay(w.b1, id, { method: 'card' });
    const fd = (await call(w.f1, 'get_order', { orderId: id })).order;
    expect(fd.payment).toMatchObject({ status: 'paid' });
    expect(fd.payment.method).toBeUndefined();
    expect(fd.payment.reference).toBeUndefined();
    expect(fd.payment.amountPoisha).toBeUndefined();
    expect(fd.payment.refunds).toBeUndefined();
    const rejected = await placedOrder(w);
    await call(w.f1, 'farmer_reject_order', { orderId: rejected, reason: 'Not available' });
    expect((await call(w.f1, 'get_order', { orderId: rejected })).order.farmerMoney).toBeNull();
  });

  test('admin sees the full money split of a payment', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    await pay(w.b1, id);
    const d = (await call(a, 'admin_get_order', { orderId: id })).order;
    expect(d.payment).toMatchObject({ status: 'paid', amountPoisha: 90000, commissionBps: 500, commissionPoisha: 4500, farmerNetPoisha: 85500, farmerOwedPoisha: 85500 });
    expect((await call(a, 'admin_list_orders', {})).orders[0].paymentStatus).toBe('paid');
  });

  test('other people cannot see the payment of an order', async () => {
    const w = await world();
    const id = await acceptedOrder(w);
    await pay(w.b1, id);
    expect(await codeOf(call(w.b2, 'get_order', { orderId: id }))).toBe('ORDER_NOT_FOUND');
    expect(await codeOf(call(w.f2, 'get_order', { orderId: id }))).toBe('ORDER_NOT_FOUND');
  });
});

describe('receipt', () => {
  test('the buyer gets the receipt of a paid order; unpaid, other buyer, farmer, admin and visitor cannot', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    expect(await codeOf(call(w.b1, 'get_receipt', { orderId: id }))).toBe('PAYMENT_NOT_FOUND');      // not paid yet
    await pay(w.b1, id, { simulateFailure: true });
    expect(await codeOf(call(w.b1, 'get_receipt', { orderId: id }))).toBe('PAYMENT_NOT_FOUND');      // a failed payment has no receipt
    await pay(w.b1, id, { method: 'bkash' });
    const r = (await call(w.b1, 'get_receipt', { orderId: id })).receipt;
    expect(r.receiptNo).toMatch(/^RC-\d{6}$/);
    expect(r.order.orderNo).toMatch(/^HX-\d{6}$/);
    expect(r.order.items).toHaveLength(1);
    expect(r.payment).toMatchObject({ status: 'paid', method: 'bkash', amountPoisha: 90000 });
    expect(JSON.stringify(r)).not.toMatch(/commission|farmerNet|0171\d{7}|@test\.com/i);
    expect(await codeOf(call(w.b2, 'get_receipt', { orderId: id }))).toBe('ORDER_NOT_FOUND');
    expect(await codeOf(call(w.f1, 'get_receipt', { orderId: id }))).toBe('FORBIDDEN');
    expect(await codeOf(call(a, 'get_receipt', { orderId: id }))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'get_receipt', { orderId: id }))).toBe('42501');
    expect(await codeOf(call(w.b1, 'get_receipt', { orderId: 999999 }))).toBe('ORDER_NOT_FOUND');
    expect(await codeOf(call(w.b1, 'get_receipt', {}))).toBe('VALIDATION_ERROR');
  });

  test('after a refund the receipt shows the refund lines, without the admin reason', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    const p = (await pay(w.b1, id)).payment;
    await call(a, 'admin_refund', { paymentId: p.id, amountPoisha: 20000, reason: 'Internal note: buyer phoned' });
    let r = (await call(w.b1, 'get_receipt', { orderId: id })).receipt;
    expect(r.payment).toMatchObject({ status: 'paid', refundedPoisha: 20000 });
    expect(r.payment.refunds).toHaveLength(1);
    expect(r.payment.refunds[0]).toMatchObject({ amountPoisha: 20000, kind: 'manual', reason: null, actorName: null });
    expect(JSON.stringify(r)).not.toMatch(/Internal note/);
    await call(a, 'admin_refund', { paymentId: p.id, reason: 'Rest of it' });
    r = (await call(w.b1, 'get_receipt', { orderId: id })).receipt;
    expect(r.payment).toMatchObject({ status: 'refunded', refundedPoisha: 90000 });
  });
});

describe('admin refund', () => {
  async function paid(w, qty = 20, buyer = w.b1, addr = w.a1) {
    const id = await acceptedOrder(w, qty, buyer, addr);
    const p = (await pay(buyer, id)).payment;
    return { id, p };
  }

  test('full refund (no amount): status refunded, refund row written, audited', async () => {
    const w = await world();
    const a = await admin();
    const { id, p } = await paid(w);
    const r = (await call(a, 'admin_refund', { paymentId: p.id, reason: 'Wrong crop delivered' })).payment;
    expect(r).toMatchObject({ status: 'refunded', refundedPoisha: 90000, farmerOwedPoisha: 0 });
    expect(r.refunds).toHaveLength(1);
    expect(r.refunds[0]).toMatchObject({ amountPoisha: 90000, kind: 'manual', reason: 'Wrong crop delivered', actorName: 'Boss admin' });
    expect(r.refunds[0].reference).toMatch(/^RFND-/);
    expect(await refundSum(p.id)).toBe(90000);
    expect(await audits('payment.refunded')).toBe(1);
    const log = (await sql(`SELECT reason, metadata FROM audit_logs WHERE action = 'payment.refunded'`)).rows[0];
    expect(log.reason).toBe('Wrong crop delivered');
    expect(log.metadata).toMatchObject({ amountPoisha: 90000, full: true, kind: 'manual' });
    expect((await call(w.b1, 'get_order', { orderId: id })).order).toMatchObject({ paymentStatus: 'refunded', status: 'accepted', canPay: false });
    // nothing left to refund, and the buyer cannot pay again
    expect(await codeOf(call(a, 'admin_refund', { paymentId: p.id, reason: 'again' }))).toBe('INVALID_PAYMENT_STATE');
    expect(await codeOf(pay(w.b1, id))).toBe('PAYMENT_REFUNDED');
  });

  test('partial refunds keep status "paid" until everything is refunded; never more than was paid', async () => {
    const w = await world();
    const a = await admin();
    const { p } = await paid(w);
    let r = (await call(a, 'admin_refund', { paymentId: p.id, amountPoisha: 30000, reason: 'Some crates damaged' })).payment;
    expect(r).toMatchObject({ status: 'paid', refundedPoisha: 30000 });
    expect(r.farmerOwedPoisha).toBe(57000);                                           // 85500 x 60000 / 90000
    r = (await call(a, 'admin_refund', { paymentId: p.id, amountPoisha: 30000, reason: 'More damage' })).payment;
    expect(r).toMatchObject({ status: 'paid', refundedPoisha: 60000 });
    expect(await codeOf(call(a, 'admin_refund', { paymentId: p.id, amountPoisha: 30001, reason: 'too much' }))).toBe('REFUND_EXCEEDS_PAID');
    expect(await codeOf(call(a, 'admin_refund', { paymentId: p.id, amountPoisha: 90000, reason: 'too much' }))).toBe('REFUND_EXCEEDS_PAID');
    r = (await call(a, 'admin_refund', { paymentId: p.id, amountPoisha: 30000, reason: 'The rest' })).payment;
    expect(r).toMatchObject({ status: 'refunded', refundedPoisha: 90000, farmerOwedPoisha: 0 });
    expect(r.refunds.map((x) => x.amountPoisha)).toEqual([30000, 30000, 30000]);
    expect(await audits('payment.refunded')).toBe(3);
    // a refund with no amount after a partial refund gives back exactly what is left
  });

  test('no amount after a partial refund refunds exactly what is left', async () => {
    const w = await world();
    const a = await admin();
    const { p } = await paid(w);
    await call(a, 'admin_refund', { paymentId: p.id, amountPoisha: 12345, reason: 'Partial first' });
    const r = (await call(a, 'admin_refund', { paymentId: p.id, reason: 'And the rest' })).payment;
    expect(r).toMatchObject({ status: 'refunded', refundedPoisha: 90000 });
    expect(r.refunds.map((x) => x.amountPoisha)).toEqual([12345, 77655]);
  });

  test('a reason is required; the amount must be a positive whole number of poisha', async () => {
    const w = await world();
    const a = await admin();
    const { p } = await paid(w);
    for (const bad of [{}, { reason: '' }, { reason: 'ab' }, { reason: 'x'.repeat(501) }, { reason: '   ' }]) {
      expect(await codeOf(call(a, 'admin_refund', { paymentId: p.id, ...bad }))).toBe('VALIDATION_ERROR');
    }
    for (const amountPoisha of [0, -5, 1.5, 'abc', true]) {
      expect(await codeOf(call(a, 'admin_refund', { paymentId: p.id, amountPoisha, reason: 'because' }))).toBe('VALIDATION_ERROR');
    }
    expect(await codeOf(call(a, 'admin_refund', { reason: 'because' }))).toBe('VALIDATION_ERROR');
    expect((await sql(`SELECT refunded_poisha FROM payments WHERE id = $1`, [p.id])).rows[0].refunded_poisha).toBe('0');
    expect(await audits('payment.refunded')).toBe(0);
  });

  test('only a PAID payment can be refunded (not pending, not failed); unknown payment is 404', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    const failed = (await pay(w.b1, id, { simulateFailure: true })).payment;
    expect(await codeOf(call(a, 'admin_refund', { paymentId: failed.id, reason: 'because' }))).toBe('INVALID_PAYMENT_STATE');
    const id2 = await acceptedOrder(w);
    const pending = (await insertPay(id2, w.b1.id, { status: 'pending' })).rows[0].id;
    expect(await codeOf(call(a, 'admin_refund', { paymentId: pending, reason: 'because' }))).toBe('INVALID_PAYMENT_STATE');
    expect(await codeOf(call(a, 'admin_refund', { paymentId: 999999, reason: 'because' }))).toBe('PAYMENT_NOT_FOUND');
  });

  test('only an admin can refund', async () => {
    const w = await world();
    const { p } = await paid(w);
    const g = await signUp('g@test.com', 'General');
    const op = await admin('op@test.com', 'operator');
    for (const who of [w.b1, w.f1, g, op]) {
      expect(await codeOf(call(who, 'admin_refund', { paymentId: p.id, reason: 'because' }))).toBe('FORBIDDEN');
    }
    expect(await codeOf(call(null, 'admin_refund', { paymentId: p.id, reason: 'because' }))).toBe('42501');
    expect(await refundSum(p.id)).toBe(0);
  });

  test('RACE: two refunds of 60000 at once on a 90000 payment: only one goes through', async () => {
    const w = await world();
    const a1 = await admin('a1@test.com');
    const a2 = await admin('a2@test.com');
    const { p } = await paid(w);
    const res = await Promise.allSettled([
      call(a1, 'admin_refund', { paymentId: p.id, amountPoisha: 60000, reason: 'Admin one' }),
      call(a2, 'admin_refund', { paymentId: p.id, amountPoisha: 60000, reason: 'Admin two' })]);
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(res.find((x) => x.status === 'rejected').reason.code).toBe('REFUND_EXCEEDS_PAID');
    expect(await refundSum(p.id)).toBe(60000);
  });

  test('RACE: five full refunds at once: one refund row, never more than was paid', async () => {
    const w = await world();
    const a = await admin();
    const { p } = await paid(w);
    const res = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => call(a, 'admin_refund', { paymentId: p.id, reason: 'Click ' + i })));
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(res.filter((x) => x.status === 'rejected').every((x) => x.reason.code === 'INVALID_PAYMENT_STATE')).toBe(true);
    expect(await refundSum(p.id)).toBe(90000);
    expect((await sql(`SELECT count(*) AS n FROM refunds`)).rows[0].n).toBe('1');
  });

  test('RACE: many partial refunds at once never add up to more than the amount', async () => {
    const w = await world();
    const a = await admin();
    const { p } = await paid(w);
    const res = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => call(a, 'admin_refund', { paymentId: p.id, amountPoisha: 25000, reason: 'Part ' + i })));
    const ok = res.filter((x) => x.status === 'fulfilled').length;
    expect(ok).toBe(3);                                                              // 3 x 25000 = 75000 fits, the 4th (100000) does not
    expect(await refundSum(p.id)).toBe(75000);
    const row = (await sql(`SELECT status, refunded_poisha FROM payments WHERE id = $1`, [p.id])).rows[0];
    expect(row).toMatchObject({ status: 'paid', refunded_poisha: '75000' });
  });

  test('refund after "completed" is allowed (money back after a dispute); complete after a FULL refund is not', async () => {
    const w = await world();
    const a = await admin();
    const one = await paid(w);
    await call(a, 'admin_complete_order', { orderId: one.id });
    const r = (await call(a, 'admin_refund', { paymentId: one.p.id, reason: 'Dispute after delivery' })).payment;
    expect(r.status).toBe('refunded');
    expect((await sql(`SELECT status FROM orders WHERE id = $1`, [one.id])).rows[0].status).toBe('completed');
    const two = await paid(w);
    await call(a, 'admin_refund', { paymentId: two.p.id, reason: 'Refund before delivery' });
    expect(await codeOf(call(a, 'admin_complete_order', { orderId: two.id }))).toBe('PAYMENT_REQUIRED');
    const three = await paid(w);
    await call(a, 'admin_refund', { paymentId: three.p.id, amountPoisha: 100, reason: 'Small refund only' });
    expect((await call(a, 'admin_complete_order', { orderId: three.id })).order.status).toBe('completed');   // still "paid"
  });
});

describe('admin: complete and cancel orders that have payments', () => {
  test('complete needs a PAID payment: not unpaid, not failed, not pending', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    expect(await codeOf(call(a, 'admin_complete_order', { orderId: id }))).toBe('PAYMENT_REQUIRED');
    await pay(w.b1, id, { simulateFailure: true });
    expect(await codeOf(call(a, 'admin_complete_order', { orderId: id }))).toBe('PAYMENT_REQUIRED');
    const id2 = await acceptedOrder(w);
    await insertPay(id2, w.b1.id, { status: 'pending' });
    expect(await codeOf(call(a, 'admin_complete_order', { orderId: id2 }))).toBe('PAYMENT_REQUIRED');
    expect((await call(a, 'admin_get_order', { orderId: id })).order.canAdminComplete).toBe(false);
    await pay(w.b1, id);
    expect((await call(a, 'admin_complete_order', { orderId: id })).order).toMatchObject({ status: 'completed', paymentStatus: 'paid' });
  });

  test('a completed order cannot be paid again', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    await pay(w.b1, id);
    await call(a, 'admin_complete_order', { orderId: id });
    expect(await codeOf(pay(w.b1, id))).toBe('ORDER_ALREADY_PAID');
  });

  test('cancelling an UNPAID accepted order refunds nothing', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    const d = (await call(a, 'admin_cancel_order', { orderId: id, reason: 'Buyer asked by phone' })).order;
    expect(d.status).toBe('cancelled');
    expect(d.paymentStatus).toBeNull();
    expect((await sql(`SELECT count(*) AS n FROM refunds`)).rows[0].n).toBe('0');
    expect(await stock(w.l1)).toBe(5000);
    const log = (await sql(`SELECT metadata FROM audit_logs WHERE action = 'order.admin_cancelled'`)).rows[0];
    expect(log.metadata.refundedPoisha).toBe(0);
  });

  test('cancelling a PAID order refunds it in full in the same transaction: stock back, refund row, two audit rows', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    const p = (await pay(w.b1, id)).payment;
    expect(await stock(w.l1)).toBe(4980);
    const d = (await call(a, 'admin_cancel_order', { orderId: id, reason: 'Farmer cannot deliver' })).order;
    expect(d).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded', refundedPoisha: 90000 });
    expect(await stock(w.l1)).toBe(5000);
    const refunds = (await sql(`SELECT * FROM refunds WHERE payment_id = $1`, [p.id])).rows;
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ kind: 'order_cancelled', reason: 'Farmer cannot deliver', outcome: 'succeeded' });
    expect(Number(refunds[0].amount_poisha)).toBe(90000);
    expect(await audits('payment.refunded')).toBe(1);
    const log = (await sql(`SELECT metadata FROM audit_logs WHERE action = 'order.admin_cancelled'`)).rows[0];
    expect(log.metadata.refundedPoisha).toBe(90000);
    // the buyer sees "refunded" and the farmer's expected money is gone
    expect((await call(w.b1, 'get_order', { orderId: id })).order.paymentStatus).toBe('refunded');
    const fd = (await call(w.f1, 'get_order', { orderId: id })).order;
    expect(fd.farmerMoney).toBeNull();                                                // cancelled orders show no earning
  });

  test('cancelling a PARTLY refunded paid order refunds only what is left', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    const p = (await pay(w.b1, id)).payment;
    await call(a, 'admin_refund', { paymentId: p.id, amountPoisha: 35000, reason: 'Damaged goods' });
    await call(a, 'admin_cancel_order', { orderId: id, reason: 'Cancel the rest' });
    const refunds = (await sql(`SELECT amount_poisha, kind FROM refunds WHERE payment_id = $1 ORDER BY id`, [p.id])).rows;
    expect(refunds.map((x) => [Number(x.amount_poisha), x.kind])).toEqual([[35000, 'manual'], [55000, 'order_cancelled']]);
    expect(await refundSum(p.id)).toBe(90000);
    expect((await sql(`SELECT status FROM payments WHERE id = $1`, [p.id])).rows[0].status).toBe('refunded');
  });

  test('cancelling an order with a pending payment closes that payment as failed', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    await insertPay(id, w.b1.id, { status: 'pending' });
    await call(a, 'admin_cancel_order', { orderId: id, reason: 'Cancelled by admin' });
    const row = (await payRows(id))[0];
    expect(row).toMatchObject({ status: 'failed', failed_reason: 'ORDER_CANCELLED' });
    expect((await sql(`SELECT count(*) AS n FROM refunds`)).rows[0].n).toBe('0');
  });

  test('a cancelled order that was refunded cannot be paid', async () => {
    const w = await world();
    const a = await admin();
    const id = await acceptedOrder(w);
    await pay(w.b1, id);
    await call(a, 'admin_cancel_order', { orderId: id, reason: 'Cancelled by admin' });
    expect(await codeOf(pay(w.b1, id))).toBe('PAYMENT_REFUNDED');
  });

  test('RACE: two admins cancel a paid order at once: one refund, the second gets INVALID_ORDER_STATE', async () => {
    const w = await world();
    const a1 = await admin('a1@test.com');
    const a2 = await admin('a2@test.com');
    const id = await acceptedOrder(w);
    const p = (await pay(w.b1, id)).payment;
    const res = await Promise.allSettled([
      call(a1, 'admin_cancel_order', { orderId: id, reason: 'Admin one' }),
      call(a2, 'admin_cancel_order', { orderId: id, reason: 'Admin two' })]);
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(res.find((x) => x.status === 'rejected').reason.code).toBe('INVALID_ORDER_STATE');
    expect(await refundSum(p.id)).toBe(90000);
    expect(await stock(w.l1)).toBe(5000);                                             // stock returned exactly once
  });

  test('RACE: a refund and a cancel at once: the buyer gets back exactly the amount, once', async () => {
    const w = await world();
    const a1 = await admin('a1@test.com');
    const a2 = await admin('a2@test.com');
    const id = await acceptedOrder(w);
    const p = (await pay(w.b1, id)).payment;
    await Promise.allSettled([
      call(a1, 'admin_refund', { paymentId: p.id, reason: 'Refund click' }),
      call(a2, 'admin_cancel_order', { orderId: id, reason: 'Cancel click' })]);
    expect(await refundSum(p.id)).toBe(90000);
    expect((await sql(`SELECT status, refunded_poisha FROM payments WHERE id = $1`, [p.id])).rows[0]).toMatchObject({ status: 'refunded', refunded_poisha: '90000' });
    expect((await sql(`SELECT status FROM orders WHERE id = $1`, [id])).rows[0].status).toBe('cancelled');
  });
});

describe('admin: payments list, detail and totals', () => {
  // A: 90000 paid, partly refunded 30000.  B: 45000 paid.  C: failed.  D: accepted, unpaid.  b2 pays order E: 30000 (farmer 1), then full refund.
  async function scene() {
    const w = await world();
    const a = await admin();
    const A = await acceptedOrder(w, 20);
    const B = await acceptedOrder(w, 10);
    const C = await acceptedOrder(w, 30);
    const D = await acceptedOrder(w, 10);
    const pa = (await pay(w.b1, A, { method: 'bkash' })).payment;
    const pb = (await pay(w.b1, B, { method: 'nagad' })).payment;
    const pc = (await pay(w.b1, C, { method: 'card', simulateFailure: true })).payment;
    await call(a, 'admin_refund', { paymentId: pa.id, amountPoisha: 30000, reason: 'Some crates damaged' });
    return { w, a, A, B, C, D, pa, pb, pc };
  }

  test('the four totals: collected, refunded, platform income, owed to farmers', async () => {
    const { a } = await scene();
    const r = await call(a, 'admin_list_payments', {});
    // collected = 90000 + 45000. refunded = 30000. farmer share: A = 85500 x 60000/90000 = 57000, B = 42750. income = 135000 - 30000 - 99750.
    expect(r.totals).toEqual({ collectedPoisha: 135000, refundedPoisha: 30000, owedToFarmersPoisha: 99750, platformIncomePoisha: 5250 });
    expect(r.totals.collectedPoisha - r.totals.refundedPoisha).toBe(r.totals.owedToFarmersPoisha + r.totals.platformIncomePoisha);
    expect(r.counts).toEqual({ paid: 2, failed: 1 });
    expect(r.payments).toHaveLength(3);
  });

  test('a full refund moves all the money out of income and farmer share', async () => {
    const { a, pb } = await scene();
    await call(a, 'admin_refund', { paymentId: pb.id, reason: 'Full refund' });
    const r = await call(a, 'admin_list_payments', {});
    expect(r.totals).toEqual({ collectedPoisha: 135000, refundedPoisha: 75000, owedToFarmersPoisha: 57000, platformIncomePoisha: 3000 });
    expect(r.counts).toEqual({ paid: 1, failed: 1, refunded: 1 });
  });

  test('totals use the snapshot of each payment, not today\'s commission', async () => {
    const { a, w } = await scene();
    await call(a, 'admin_set_commission', { commissionPercent: '50' });
    const E = await acceptedOrder(w, 10);
    await pay(w.b1, E);                                                              // 45000 at 50%: farmer 22500, income 22500
    const r = await call(a, 'admin_list_payments', {});
    expect(r.totals).toEqual({ collectedPoisha: 180000, refundedPoisha: 30000, owedToFarmersPoisha: 99750 + 22500, platformIncomePoisha: 5250 + 22500 });
  });

  test('list rows: names, order number, money; no phone number or e-mail; filter by status', async () => {
    const { a, w, A } = await scene();
    const r = await call(a, 'admin_list_payments', {});
    const row = r.payments.find((x) => x.orderId === A);
    expect(row).toMatchObject({ paymentNo: expect.stringMatching(/^PAY-\d{6}$/), buyerName: 'Karim Traders', farmerName: 'Rahim Farmer', method: 'bkash',
      status: 'paid', amountPoisha: 90000, refundedPoisha: 30000, commissionPoisha: 4500, farmerOwedPoisha: 57000 });
    expect(JSON.stringify(r)).not.toMatch(/0171\d{7}|@test\.com|storage|document|card_number/i);
    expect((await call(a, 'admin_list_payments', { status: 'failed' })).payments.map((x) => x.status)).toEqual(['failed']);
    expect((await call(a, 'admin_list_payments', { status: 'refunded' })).payments).toEqual([]);
    expect(await codeOf(call(a, 'admin_list_payments', { status: 'weird' }))).toBe('VALIDATION_ERROR');
    expect(w.b1.id).toBeTruthy();
  });

  test('search: payment number, order number, bare number, buyer / farmer name, provider reference', async () => {
    const { a, A, B, pa, pb } = await scene();
    const ids = async (q) => (await call(a, 'admin_list_payments', { q })).payments.map((x) => x.id);
    expect(await ids(`PAY-${String(pa.id).padStart(6, '0')}`)).toEqual([pa.id]);
    expect(await ids(`pay${pb.id}`)).toEqual([pb.id]);
    expect(await ids(`HX-${String(B).padStart(6, '0')}`)).toEqual([pb.id]);
    expect(await ids(String(A))).toContain(pa.id);
    expect((await ids('Karim')).length).toBe(3);
    expect((await ids('Rahim')).length).toBe(3);
    expect(await ids('Salam')).toEqual([]);
    expect(await ids(pa.reference)).toEqual([pa.id]);
    expect(await ids('no-such-thing')).toEqual([]);
    expect(await ids('%')).toEqual([]);                                              // wildcard characters are not wildcards
  });

  test('pages: limit + beforeId', async () => {
    const { a } = await scene();
    const p1 = await call(a, 'admin_list_payments', { limit: 2 });
    expect(p1.payments).toHaveLength(2);
    expect(p1.hasMore).toBe(true);
    expect(p1.payments[0].id).toBeGreaterThan(p1.payments[1].id);
    const p2 = await call(a, 'admin_list_payments', { limit: 2, beforeId: p1.payments[1].id });
    expect(p2.payments).toHaveLength(1);
    expect(p2.hasMore).toBe(false);
    expect(p1.totals).toEqual(p2.totals);                                            // totals are over all payments, not the page
  });

  test('empty list: zero totals', async () => {
    const a = await admin();
    const r = await call(a, 'admin_list_payments', {});
    expect(r).toEqual({ payments: [], hasMore: false, counts: {}, totals: { collectedPoisha: 0, refundedPoisha: 0, owedToFarmersPoisha: 0, platformIncomePoisha: 0 } });
  });

  test('detail: refunds with reason and admin name; unknown id is 404', async () => {
    const { a, pa } = await scene();
    const d = (await call(a, 'admin_get_payment', { paymentId: pa.id })).payment;
    expect(d).toMatchObject({ id: pa.id, orderNo: expect.stringMatching(/^HX-/), commissionBps: 500, farmerNetPoisha: 85500, refundedPoisha: 30000 });
    expect(d.refunds).toHaveLength(1);
    expect(d.refunds[0]).toMatchObject({ amountPoisha: 30000, reason: 'Some crates damaged', actorName: 'Boss admin' });
    expect(await codeOf(call(a, 'admin_get_payment', { paymentId: 999999 }))).toBe('PAYMENT_NOT_FOUND');
    expect(await codeOf(call(a, 'admin_get_payment', {}))).toBe('VALIDATION_ERROR');
  });

  test('buyers, farmers, general users, operators and visitors cannot use the admin payment functions', async () => {
    const { w, pa } = await scene();
    const g = await signUp('g@test.com', 'General');
    const op = await admin('op@test.com', 'operator');
    for (const who of [w.b1, w.f1, g, op]) {
      expect(await codeOf(call(who, 'admin_list_payments', {}))).toBe('FORBIDDEN');
      expect(await codeOf(call(who, 'admin_get_payment', { paymentId: pa.id }))).toBe('FORBIDDEN');
      expect(await codeOf(call(who, 'admin_get_settings'))).toBe('FORBIDDEN');
      expect(await codeOf(call(who, 'admin_set_commission', { commissionPercent: '1' }))).toBe('FORBIDDEN');
    }
    for (const [fn, arg] of [['admin_list_payments', {}], ['admin_get_payment', { paymentId: pa.id }], ['admin_get_settings'], ['admin_set_commission', { commissionPercent: '1' }]]) {
      expect(await codeOf(call(null, fn, arg))).toBe('42501');
    }
    expect((await sql(`SELECT commission_bps FROM platform_settings`)).rows[0].commission_bps).toBe(500);
  });
});

describe('admin: commission setting', () => {
  test('default 5%, change is saved and audited, same value writes nothing', async () => {
    const a = await admin();
    expect((await call(a, 'admin_get_settings')).settings).toMatchObject({ commissionBps: 500, updatedByName: null });
    const r = (await call(a, 'admin_set_commission', { commissionPercent: '7.5' })).settings;
    expect(r).toMatchObject({ commissionBps: 750, updatedByName: 'Boss admin' });
    expect((await call(a, 'admin_get_settings')).settings.commissionBps).toBe(750);
    const log = (await sql(`SELECT actor_id, metadata FROM audit_logs WHERE action = 'settings.commission_changed'`)).rows;
    expect(log).toHaveLength(1);
    expect(log[0].metadata).toEqual({ fromBps: 500, toBps: 750 });
    await call(a, 'admin_set_commission', { commissionPercent: '7.50' });             // same value: nothing new
    expect(await audits('settings.commission_changed')).toBe(1);
  });

  test('0% and 50% are allowed; more than 50%, negative, too many decimals, text, missing are not', async () => {
    const a = await admin();
    expect((await call(a, 'admin_set_commission', { commissionPercent: '0' })).settings.commissionBps).toBe(0);
    expect((await call(a, 'admin_set_commission', { commissionPercent: '50' })).settings.commissionBps).toBe(5000);
    expect((await call(a, 'admin_set_commission', { commissionPercent: '0.01' })).settings.commissionBps).toBe(1);
    for (const bad of ['50.01', '51', '99', '100', '-1', '5.123', 'abc', '', ' ', '5%', '1e1', null]) {
      expect(await codeOf(call(a, 'admin_set_commission', { commissionPercent: bad }))).toBe('VALIDATION_ERROR');
    }
    expect(await codeOf(call(a, 'admin_set_commission', {}))).toBe('VALIDATION_ERROR');
    expect((await call(a, 'admin_get_settings')).settings.commissionBps).toBe(1);
  });

  test('RACE: two admins change the commission at once: a valid value is kept and every change is audited', async () => {
    const a1 = await admin('a1@test.com');
    const a2 = await admin('a2@test.com');
    await Promise.all([call(a1, 'admin_set_commission', { commissionPercent: '8' }), call(a2, 'admin_set_commission', { commissionPercent: '9' })]);
    const bps = (await sql(`SELECT commission_bps FROM platform_settings`)).rows[0].commission_bps;
    expect([800, 900]).toContain(bps);
    const log = (await sql(`SELECT metadata FROM audit_logs WHERE action = 'settings.commission_changed' ORDER BY id`)).rows;
    expect(log).toHaveLength(2);
    expect(log[1].metadata.fromBps).toBe(log[0].metadata.toBps);                      // the changes form one chain: no lost update
  });
});
