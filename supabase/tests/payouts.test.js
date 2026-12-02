// Module 9: farmer payout details, settlement, manual payouts, HarvestX income (FR-31, FR-32).
// Money: 20 kg x 4500 = 90000. Commission 5% = 4500. Farmer owed 85500. Delivery charge 6000 is HarvestX income.
const { reset, call, codeOf, sql, rawAs, close } = require('./helpers');
const F = require('./fixtures');

beforeEach(reset);
afterAll(close);

const bkash = { method: 'bkash', accountName: 'Rahim Farmer', accountNumber: '01712345678' };
const details = async (w, farmer = w.f1, arg = bkash) => call(farmer, 'farmer_save_payout_details', arg);
const verify = (w, farmerId) => call(w.admin, 'admin_verify_payout_details', { farmerId });
// a completed order of f1 with verified payout details; returns { id, payoutId }
async function ready(w, o = {}) {
  await details(w);
  await verify(w, w.f1.id);
  const id = await F.completed(w, { charge: 6000, ...o });
  return { id, payoutId: Number((await F.payoutOf(id)).id) };
}
const act = (w, payoutId, action, extra = {}) => call(w.admin, 'admin_payout_action', { payoutId, action, ...extra });

describe('farmer payout details', () => {
  test('bKash / Nagad need a mobile number, bank needs bank name and account number; only farmers can save', async () => {
    const w = await F.world();
    for (const who of [w.b1, w.g, w.admin]) expect(await codeOf(call(who, 'farmer_save_payout_details', bkash))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'farmer_save_payout_details', bkash))).toBe('42501');
    expect(await codeOf(details(w, w.f1, { ...bkash, accountNumber: '12345' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(details(w, w.f1, { ...bkash, accountNumber: 'abcdefghijk' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(details(w, w.f1, { ...bkash, method: 'paypal' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(details(w, w.f1, { ...bkash, accountName: 'R' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(details(w, w.f1, { method: 'bank', accountName: 'Rahim', accountNumber: '1234567890' }))).toBe('VALIDATION_ERROR');   // bank name missing
    expect(await codeOf(details(w, w.f1, { method: 'bank', accountName: 'Rahim', accountNumber: '123', bankName: 'Sonali Bank' }))).toBe('VALIDATION_ERROR');
    const r = (await details(w, w.f1, { method: 'bank', accountName: 'Rahim', accountNumber: '১২৩৪৫৬৭৮৯০', bankName: 'Sonali Bank', branchName: 'Savar' })).details;   // Bangla digits are accepted
    expect(r).toMatchObject({ method: 'bank', last4: '7890', bankName: 'Sonali Bank', verified: false });
    expect(JSON.stringify(r)).not.toMatch(/1234567890/);
  });

  test('the full number is stored encrypted and never returned; changing anything needs a new check, saving the same details does not', async () => {
    const w = await F.world();
    await details(w);
    const raw = await F.row(`SELECT account_number_enc, account_last4 FROM payout_details WHERE farmer_id = $1`, [w.f1.id]);
    expect(String(raw.account_number_enc)).not.toContain('01712345678');
    expect(raw.account_last4).toBe('5678');
    expect(JSON.stringify(await call(w.f1, 'farmer_get_payout_details'))).not.toMatch(/01712345678/);
    expect((await call(w.f2, 'farmer_get_payout_details')).details).toBeNull();                      // another farmer has his own (empty)
    await verify(w, w.f1.id);
    expect((await details(w)).details.verified).toBe(true);                                          // same details: still verified
    expect((await details(w, w.f1, { ...bkash, method: 'nagad' })).details.verified).toBe(false);    // changed: verified again by staff
    await verify(w, w.f1.id);
    expect((await details(w, w.f1, { ...bkash, accountNumber: '01812345678' })).details).toMatchObject({ verified: false, last4: '5678' });
  });

  test('the admin verifies and reveals; the reveal is audited; operators, buyers, farmers and visitors cannot', async () => {
    const w = await F.world();
    await details(w);
    for (const who of [w.op, w.b1, w.f1, w.g]) {
      expect(await codeOf(call(who, 'admin_verify_payout_details', { farmerId: w.f1.id }))).toBe('FORBIDDEN');
      expect(await codeOf(call(who, 'admin_reveal_payout_number', { farmerId: w.f1.id }))).toBe('FORBIDDEN');
      expect(await codeOf(call(who, 'admin_get_payout_details', { farmerId: w.f1.id }))).toBe('FORBIDDEN');
    }
    expect(await codeOf(call(null, 'admin_reveal_payout_number', { farmerId: w.f1.id }))).toBe('42501');
    expect(await codeOf(call(w.admin, 'admin_reveal_payout_number', { farmerId: w.f2.id }))).toBe('PAYOUT_DETAILS_NOT_FOUND');
    expect(await codeOf(call(w.admin, 'admin_verify_payout_details', { farmerId: 987654 }))).toBe('PAYOUT_DETAILS_NOT_FOUND');
    expect(JSON.stringify(await call(w.admin, 'admin_get_payout_details', { farmerId: w.f1.id }))).not.toMatch(/01712345678/);
    expect((await call(w.admin, 'admin_verify_payout_details', { farmerId: w.f1.id })).details.verified).toBe(true);
    expect(await F.audits('payout_details.revealed')).toBe(0);
    expect((await call(w.admin, 'admin_reveal_payout_number', { farmerId: w.f1.id })).accountNumber).toBe('01712345678');
    expect(await F.audits('payout_details.revealed')).toBe(1);
    expect(await F.audits('payout_details.verified')).toBe(1);
    expect((await call(w.admin, 'admin_verify_payout_details', { farmerId: w.f1.id, verified: false })).details.verified).toBe(false);
  });
});

describe('payout creation and the farmer settlement', () => {
  test('a payout is created (pending) when the order is accepted, with the farmer money rule', async () => {
    const w = await F.world();
    const id = await F.delivered(w, { charge: 6000 });
    expect(await F.payoutOf(id)).toBeUndefined();                                                  // not accepted yet: nothing to pay
    let me = await call(w.f1, 'list_my_payouts');
    expect(me.totals).toMatchObject({ pendingPoisha: 0, paidPoisha: 0, notYetPayablePoisha: 85500 });
    await call(w.b1, 'buyer_accept_delivery', { orderId: id });
    me = await call(w.f1, 'list_my_payouts');
    expect(me.totals).toMatchObject({ pendingPoisha: 85500, paidPoisha: 0, notYetPayablePoisha: 0 });
    expect(me.rows[0]).toMatchObject({ orderId: id, orderedValuePoisha: 90000, commissionPoisha: 4500, deductionPoisha: 0, netPoisha: 85500 });
    expect(me.rows[0].payout).toMatchObject({ status: 'pending', amountPoisha: 85500 });
  });

  test('the flat transport deduction is taken from the farmer, but never more than his share', async () => {
    const w = await F.world();
    await call(w.admin, 'admin_set_delivery_settings', { transportDeductionPoisha: 2000 });
    const id = await F.completed(w, { charge: 6000 });
    expect(Number((await F.payoutOf(id)).amount_poisha)).toBe(85500 - 2000);
    // tiny order: the deduction is capped at what the farmer would get (10 kg x 4500 = 45000 -> share 42750)
    await call(w.admin, 'admin_set_delivery_settings', { transportDeductionPoisha: 100000000 });
    const id2 = await F.completed(w, { qty: 10, charge: 3000 });
    expect(await F.payoutOf(id2)).toBeUndefined();                                                  // everything was taken: nothing to pay
    const inc = (await call(w.admin, 'admin_income')).income;
    expect(inc.collectedPoisha - inc.refundedPoisha).toBe(inc.owedToFarmersPoisha + inc.totalIncomePoisha);
  });

  test('each farmer sees only his own settlement; only farmers can open it', async () => {
    const w = await F.world();
    await F.completed(w, { charge: 6000 });
    expect((await call(w.f2, 'list_my_payouts')).rows).toEqual([]);
    for (const who of [w.b1, w.g, w.admin, w.op]) expect(await codeOf(call(who, 'list_my_payouts'))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'list_my_payouts'))).toBe('42501');
  });

  test('the farmer never sees the buyer, the delivery charge or the other farmers in his settlement', async () => {
    const w = await F.world();
    await F.completed(w, { charge: 6000 });
    expect(JSON.stringify(await call(w.f1, 'list_my_payouts'))).not.toMatch(/Karim|6000|b1@test|01712345678/);
  });
});

describe('admin_payout_action', () => {
  test('only the admin; unknown payout is 404; the input is checked', async () => {
    const w = await F.world();
    const { payoutId } = await ready(w);
    for (const who of [w.op, w.b1, w.f1, w.g]) expect(await codeOf(call(who, 'admin_payout_action', { payoutId, action: 'processing' }))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'admin_payout_action', { payoutId, action: 'processing' }))).toBe('42501');
    expect(await codeOf(act(w, 987654, 'processing'))).toBe('PAYOUT_NOT_FOUND');
    expect(await codeOf(act(w, payoutId, 'paid'))).toBe('VALIDATION_ERROR');                          // reference needed
    expect(await codeOf(act(w, payoutId, 'paid', { reference: 'ab' }))).toBe('VALIDATION_ERROR');
    expect(await codeOf(act(w, payoutId, 'cancelled'))).toBe('VALIDATION_ERROR');
  });

  test('the normal path: pending -> processing -> paid, with the provider reference, history and audit rows', async () => {
    const w = await F.world();
    const { payoutId } = await ready(w);
    await act(w, payoutId, 'processing');
    const r = (await act(w, payoutId, 'paid', { reference: 'BKASH-TX-778899' })).payout;
    expect(r).toMatchObject({ status: 'paid', reference: 'BKASH-TX-778899', amountPoisha: 85500 });
    const d = (await call(w.admin, 'admin_get_payout', { payoutId })).payout;
    expect(d.events.map((e) => e.toStatus)).toEqual(['pending', 'processing', 'paid']);
    expect(d).toMatchObject({ netPoisha: 85500, commissionPoisha: 4500, detailsStatus: 'verified', last4: '5678' });
    expect(await F.audits('payout.processing')).toBe(1);
    expect(await F.audits('payout.paid')).toBe(1);
    const me = await call(w.f1, 'list_my_payouts');
    expect(me.totals).toMatchObject({ pendingPoisha: 0, paidPoisha: 85500 });
    expect(me.rows[0].payout).toMatchObject({ status: 'paid', reference: 'BKASH-TX-778899' });
  });

  test('pending can go straight to paid; paid is final except "reversed"; wrong steps are refused', async () => {
    const w = await F.world();
    const { payoutId } = await ready(w);
    expect(await codeOf(act(w, payoutId, 'failed', { reason: 'Never started' }))).toBe('INVALID_PAYOUT_STATE');
    expect(await codeOf(act(w, payoutId, 'reversed', { reason: 'Never paid' }))).toBe('INVALID_PAYOUT_STATE');
    await act(w, payoutId, 'paid', { reference: 'TX-1000' });
    expect((await call(w.admin, 'admin_get_payout', { payoutId })).payout.events.map((e) => [e.fromStatus, e.toStatus])).toEqual([[null, 'pending'], ['pending', 'paid']]);   // the history says what really happened
    for (const a of ['processing', 'paid']) expect(await codeOf(act(w, payoutId, a, { reference: 'TX-2000' }))).toBe('INVALID_PAYOUT_STATE');
    expect(await codeOf(act(w, payoutId, 'failed', { reason: 'Too late' }))).toBe('INVALID_PAYOUT_STATE');
  });

  test('failed (reason needed) can be tried again; reversed (reason needed) makes a new pending payout', async () => {
    const w = await F.world();
    const { id, payoutId } = await ready(w);
    await act(w, payoutId, 'processing');
    expect(await codeOf(act(w, payoutId, 'failed'))).toBe('VALIDATION_ERROR');
    await act(w, payoutId, 'failed', { reason: 'Wallet number rejected by bKash' });
    await act(w, payoutId, 'processing');
    await act(w, payoutId, 'paid', { reference: 'TX-5555' });
    expect(await codeOf(act(w, payoutId, 'reversed'))).toBe('VALIDATION_ERROR');
    await act(w, payoutId, 'reversed', { reason: 'Provider returned the money' });
    const live = await F.payoutOf(id);
    expect(live).toMatchObject({ status: 'pending' });
    expect(Number(live.id)).not.toBe(payoutId);
    expect(Number(live.amount_poisha)).toBe(85500);
    expect((await sql(`SELECT count(*) AS n FROM payouts WHERE order_id = $1`, [id])).rows[0].n).toBe('2');
  });

  test('processing and paid need VERIFIED payout details', async () => {
    const w = await F.world();
    const id = await F.completed(w, { charge: 6000 });
    const payoutId = Number((await F.payoutOf(id)).id);
    expect(await codeOf(act(w, payoutId, 'processing'))).toBe('PAYOUT_DETAILS_NOT_VERIFIED');            // no details at all
    await details(w);
    expect(await codeOf(act(w, payoutId, 'paid', { reference: 'TX-1234' }))).toBe('PAYOUT_DETAILS_NOT_VERIFIED');   // saved but not verified
    await verify(w, w.f1.id);
    await act(w, payoutId, 'paid', { reference: 'TX-1234' });
  });

  test('history is append-only', async () => {
    const w = await F.world();
    const { payoutId } = await ready(w);
    await act(w, payoutId, 'processing');
    await expect(sql(`UPDATE payout_events SET reason = 'x' WHERE payout_id = $1`, [payoutId])).rejects.toBeTruthy();
    await expect(sql(`DELETE FROM payout_events WHERE payout_id = $1`, [payoutId])).rejects.toBeTruthy();
  });
});

describe('refunds and payouts', () => {
  test('a refund while the payout is pending changes the payout amount', async () => {
    const w = await F.world();
    const { id, payoutId } = await ready(w);
    const pay = await F.payOf(id);
    await call(w.admin, 'admin_refund', { paymentId: pay.id, amountPoisha: 20000, reason: 'Goodwill refund' });
    expect(Number((await F.row(`SELECT amount_poisha FROM payouts WHERE id = $1`, [payoutId])).amount_poisha)).toBe(70000 - 3500);
  });

  test('a delivery-money refund never reduces the farmer', async () => {
    const w = await F.world();
    const { id, payoutId } = await ready(w);
    const pay = await F.payOf(id);
    await call(w.admin, 'admin_refund', { paymentId: pay.id, amountPoisha: 6000, target: 'delivery', reason: 'Late delivery' });
    expect(Number((await F.row(`SELECT amount_poisha FROM payouts WHERE id = $1`, [payoutId])).amount_poisha)).toBe(85500);
    expect(Number((await F.payOf(id)).refunded_delivery_poisha)).toBe(6000);
  });

  test('refunding the whole product while pending cancels the payout (nothing to pay)', async () => {
    const w = await F.world();
    const { id, payoutId } = await ready(w);
    const pay = await F.payOf(id);
    await call(w.admin, 'admin_refund', { paymentId: pay.id, amountPoisha: 90000, target: 'product', reason: 'Order refused at the door' });
    expect((await F.row(`SELECT status FROM payouts WHERE id = $1`, [payoutId])).status).toBe('reversed');
    expect(await F.payoutOf(id)).toBeUndefined();
  });

  test('once the payout is processing or paid, a refund is refused (REFUND_AFTER_PAYOUT)', async () => {
    const w = await F.world();
    const { id, payoutId } = await ready(w);
    const pay = await F.payOf(id);
    await act(w, payoutId, 'processing');
    expect(await codeOf(call(w.admin, 'admin_refund', { paymentId: pay.id, amountPoisha: 1000, reason: 'Too late now' }))).toBe('REFUND_AFTER_PAYOUT');
    await act(w, payoutId, 'paid', { reference: 'TX-9999' });
    expect(await codeOf(call(w.admin, 'admin_refund', { paymentId: pay.id, reason: 'Too late now' }))).toBe('REFUND_AFTER_PAYOUT');
    expect(Number((await F.payOf(id)).refunded_poisha)).toBe(0);
  });
});

describe('races', () => {
  test('RACE: the admin presses "paid" 5 times at once: one wins, the farmer is paid once', async () => {
    const w = await F.world();
    const { payoutId } = await ready(w);
    const rs = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => act(w, payoutId, 'paid', { reference: 'TX-RACE-' + i })));
    expect(rs.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect((await sql(`SELECT count(*) AS n FROM payout_events WHERE payout_id = $1 AND to_status = 'paid'`, [payoutId])).rows[0].n).toBe('1');
    expect(await F.audits('payout.paid')).toBe(1);
  });

  test('RACE: "paid" and a refund at once: either the farmer is paid the right amount, or the refund goes first; never both wrong', async () => {
    const w = await F.world();
    const { id, payoutId } = await ready(w);
    const pay = await F.payOf(id);
    await Promise.allSettled([
      act(w, payoutId, 'paid', { reference: 'TX-RACE-1' }),
      call(w.admin, 'admin_refund', { paymentId: pay.id, amountPoisha: 30000, reason: 'Goodwill refund' }),
    ]);
    const po = await F.row(`SELECT status, amount_poisha FROM payouts WHERE id = $1`, [payoutId]);
    const p = await F.payOf(id);
    const owed = (90000 - Number(p.refunded_product_poisha)) - Math.round((90000 - Number(p.refunded_product_poisha)) * 0.05);
    expect(Number(po.amount_poisha)).toBe(owed);                                                    // what he gets always matches what is refunded
    // the full 85500 was paid  =>  the refund must have been refused (if the refund went first, the payout was lowered before it was paid)
    if (po.status === 'paid' && Number(po.amount_poisha) === 85500) expect(Number(p.refunded_poisha)).toBe(0);
  });

  test('RACE: paid and processing at once: the farmer ends up paid or processing, never twice paid', async () => {
    const w = await F.world();
    const { payoutId } = await ready(w);
    await Promise.allSettled([act(w, payoutId, 'processing'), act(w, payoutId, 'paid', { reference: 'TX-RACE-2' }), act(w, payoutId, 'paid', { reference: 'TX-RACE-3' })]);
    expect(Number((await sql(`SELECT count(*) AS n FROM payout_events WHERE payout_id = $1 AND to_status = 'paid'`, [payoutId])).rows[0].n)).toBeLessThanOrEqual(1);
    expect((await sql(`SELECT count(*) AS n FROM payouts WHERE order_id = (SELECT order_id FROM payouts WHERE id = $1) AND status <> 'reversed'`, [payoutId])).rows[0].n).toBe('1');
  });

  test('the database allows only one live payout per order', async () => {
    const w = await F.world();
    const { id } = await ready(w);
    await expect(sql(`INSERT INTO payouts (order_id, farmer_id, amount_poisha) VALUES ($1, $2, 1000)`, [id, w.f1.id])).rejects.toMatchObject({ code: '23505' });
  });
});

describe('admin payout list and income', () => {
  test('list: counts, filter, search by order / farmer / reference, totals, pages; staff only the admin', async () => {
    const w = await F.world();
    await details(w);
    await verify(w, w.f1.id);
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await F.completed(w, { charge: 6000 }));
    const pids = [];
    for (const id of ids) pids.push(Number((await F.payoutOf(id)).id));
    await act(w, pids[0], 'paid', { reference: 'TX-LIST-1' });
    await act(w, pids[1], 'processing');
    const all = await call(w.admin, 'admin_list_payouts', {});
    expect(all.payouts.length).toBe(3);
    expect(all.counts).toMatchObject({ paid: 1, processing: 1, pending: 1 });
    expect(all.totals).toMatchObject({ paidPoisha: 85500, toPayPoisha: 171000 });
    expect((await call(w.admin, 'admin_list_payouts', { status: 'paid' })).payouts.map((x) => x.id)).toEqual([pids[0]]);
    expect((await call(w.admin, 'admin_list_payouts', { q: 'TX-LIST-1' })).payouts.length).toBe(1);
    expect((await call(w.admin, 'admin_list_payouts', { q: 'Rahim' })).payouts.length).toBe(3);
    expect((await call(w.admin, 'admin_list_payouts', { q: 'Salam' })).payouts.length).toBe(0);
    expect((await call(w.admin, 'admin_list_payouts', { q: 'HX-' + ids[2] })).payouts.map((x) => x.orderId)).toEqual([ids[2]]);
    const p1 = await call(w.admin, 'admin_list_payouts', { limit: 2 });
    expect(p1.hasMore).toBe(true);
    const p2 = await call(w.admin, 'admin_list_payouts', { limit: 2, beforeId: p1.payouts[1].id });
    expect(p2.payouts.length).toBe(1);
    expect(p2.hasMore).toBe(false);
    for (const who of [w.op, w.b1, w.f1, w.g]) expect(await codeOf(call(who, 'admin_list_payouts', {}))).toBe('FORBIDDEN');
    expect(await codeOf(call(null, 'admin_list_payouts', {}))).toBe('42501');
    expect(await codeOf(call(w.admin, 'admin_get_payout', { payoutId: 99999 }))).toBe('PAYOUT_NOT_FOUND');
    expect(JSON.stringify(all)).not.toMatch(/01712345678|@test\.com/);                                 // the full number and e-mails are never in the list
  });

  test('income: commission + deduction + delivery kept; collected - refunded = owed + income; delivery profit uses the transport cost', async () => {
    const w = await F.world();
    await call(w.admin, 'admin_set_delivery_settings', { transportDeductionPoisha: 1000 });
    await details(w);
    await verify(w, w.f1.id);
    const a = await F.completed(w, { charge: 6000 });
    await call(w.op, 'staff_set_transport_cost', { orderId: a, costPoisha: 2500 });
    await F.completed(w, { charge: 6000, factor: 0.5 });                                              // shortage: half is refunded to the buyer
    await act(w, Number((await F.payoutOf(a)).id), 'paid', { reference: 'TX-INC-1' });
    const inc = (await call(w.admin, 'admin_income')).income;
    expect(inc.collectedPoisha).toBe(96000 * 2);
    expect(inc.refundedPoisha).toBe(45000);
    expect(inc.collectedPoisha - inc.refundedPoisha).toBe(inc.owedToFarmersPoisha + inc.totalIncomePoisha);
    expect(inc.totalIncomePoisha).toBe(inc.commissionPoisha + inc.deductionPoisha + inc.deliveryIncomePoisha);
    expect(inc).toMatchObject({ deliveryIncomePoisha: 12000, deductionPoisha: 2000, transportCostPoisha: 2500, deliveryProfitPoisha: 9500 });
    expect(inc.paidToFarmersPoisha).toBe(84500);
    expect(inc.stillToPayPoisha).toBe(inc.owedToFarmersPoisha - 84500);
    for (const who of [w.op, w.b1, w.f1, w.g]) expect(await codeOf(call(who, 'admin_income'))).toBe('FORBIDDEN');
  });

  test('the payout tables are closed to the API roles', async () => {
    const w = await F.world();
    await ready(w);
    for (const t of ['payouts', 'payout_events', 'payout_details', 'settlements']) {
      expect(await rawAs(w.f1, `SELECT * FROM public.${t}`)).toEqual([]);
      expect(await rawAs(null, `SELECT * FROM public.${t}`)).toEqual([]);
    }
  });
});
