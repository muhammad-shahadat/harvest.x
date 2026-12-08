import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useAuth } from '../AuthContext';
import { errorMessage } from '../i18n';
import { bdtToPoisha, formatBdt, poishaToBdtText, todayBd } from '../format';
import { OrderBody, ReasonBox } from '../components/OrderBits';
import { ComplaintCard, PhotoPick, proofForm, StageBadge } from '../components/DeliveryBits';

// yyyy-mm-dd + n days (calendar days, no time zone surprises)
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Module 8: one order for HarvestX staff (admin and operator). Each step has its own small form; the database says which steps are open
// (canStaffSetDelivery / canStaffAssign / canStaffPickup / canStaffUpdate / canResolve) and checks everything again when a button is pressed.
export default function StaffOrder() {
  const { id } = useParams();
  const { t } = useTranslation();
  const { user } = useAuth();
  const admin = user.role === 'admin';
  const [o, setO] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [cancelling, setCancelling] = useState(false);

  const load = () => api(`/api/staff/orders/${id}`).then((d) => setO(d.order)).catch((e) => setError(errorMessage(e)));
  useEffect(() => { setO(null); setError(''); load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  // run one action: busy flag, error text, then reload the order
  const run = async (fn, okText) => {
    setBusy(true); setError(''); setDone('');
    try { await fn(); setDone(okText); await load(); return true; } catch (e) { setError(errorMessage(e)); load(); return false; } finally { setBusy(false); }
  };

  if (!o) return error ? <div><p className="error">{error}</p><Link className="back" to="/staff/deliveries">← {t('delivery.board.title')}</Link></div> : <p className="loading">{t('common.loading')}</p>;

  return (
    <div>
      <Link className="back" to="/staff/deliveries">← {t('delivery.board.title')}</Link>
      <div className="page-head"><h1>{t('orders.order')} {o.orderNo}</h1><StageBadge stage={o.stage} /></div>
      {done && <p className="success">{done}</p>}
      {error && <p className="error">{error}</p>}
      <OrderBody o={o} admin />

      <DeliveryGuide o={o} busy={busy} run={run} />
      {o.canStaffReady && <MarkReady o={o} busy={busy} run={run} />}
      {o.canStaffSetDelivery && <SetDelivery o={o} busy={busy} run={run} />}
      {o.canStaffAssign && <AssignVehicle o={o} busy={busy} run={run} />}
      {o.canStaffPickup && <RecordPickup o={o} busy={busy} run={run} />}
      {o.canStaffUpdate && <UpdateShipment o={o} busy={busy} run={run} />}
      {o.shipment && <TransportCost o={o} busy={busy} run={run} />}
      {admin && o.canResolve && <ResolveComplaint o={o} busy={busy} run={run} />}

      {admin && o.canAdminCancel && (
        <div className="card">
          <div className="my-actions order-actions"><button className="btn btn-danger" disabled={busy} onClick={() => setCancelling(!cancelling)}>{t('orders.adminCancel')}</button>
            {o.payment && <Link className="btn btn-small" to={`/admin/payments/${o.payment.id}`}>{t('payment.admin.openPayment')}</Link>}</div>
          <p className="muted small">{t('orders.adminHint')}</p>
        </div>
      )}
      {cancelling && <ReasonBox required danger busy={busy} label={t('orders.cancelReason')} confirmLabel={t('orders.cancelConfirm')} onClose={() => setCancelling(false)}
        onConfirm={(reason) => run(() => api(`/api/admin/orders/${o.id}/cancel`, { method: 'POST', body: { reason } }), t('orders.cancelledOk')).then(() => setCancelling(false))} />}
      {admin && o.payout && <div className="card"><p>{t('payout.title')}: <Link to={`/admin/payouts/${o.payout.id}`}>{t(`payout.status.${o.payout.status}`)} · {formatBdt(o.payout.amountPoisha)}</Link></p></div>}
    </div>
  );
}

// "Where is this delivery and what is next": one list from charge to delivered, so staff never wonder why a form is missing.
// Every step is worked out from what the database already sent (o.deliveryChargePoisha, o.paymentStatus, o.shipment).
// The NEXT step has a button: "mark ready" and "on the way" run at once; the others jump to their form below.
const goTo = (id) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
function DeliveryGuide({ o, busy, run }) {
  const { t } = useTranslation();
  if (o.status !== 'accepted' && o.status !== 'completed') return null;
  const sh = o.shipment;
  const st = sh?.status;
  const steps = [
    ['charge', o.deliveryChargePoisha != null],
    ['paid', ['paid', 'refunded'].includes(o.paymentStatus)],
    ['ready', !!sh?.readyAt],
    ['vehicle', !!sh?.vehicle],
    ['pickup', !!sh && st !== 'scheduled'],
    ['transit', ['in_transit', 'delivery_attempted', 'delivery_exception', 'delivered'].includes(st)],
    ['delivered', st === 'delivered'],
  ];
  const next = steps.findIndex(([, done]) => !done);
  const key = next === -1 ? null : steps[next][0];
  // what the button does (null = nothing staff can do right now, e.g. waiting for the buyer's payment)
  const action = {
    charge: o.canStaffSetDelivery && (() => goTo('form-charge')),
    ready: o.canStaffReady && (() => { if (window.confirm(t('delivery.staff.readyConfirm'))) run(() => api(`/api/staff/orders/${o.id}/ready`, { method: 'POST', body: {} }), t('delivery.staff.readyOk')); }),
    vehicle: o.canStaffAssign && (() => goTo('form-vehicle')),
    pickup: o.canStaffPickup && (() => goTo('form-pickup')),
    transit: o.canStaffUpdate && (() => run(() => api(`/api/staff/orders/${o.id}/shipment`, { method: 'POST', body: { status: 'in_transit' } }), t('delivery.staff.updateOk'))),
    delivered: o.canStaffUpdate && (() => goTo('form-update')),
  }[key];
  // while the order waits for payment the vehicle form can still be open later, so "ready" may also have a sibling: show the vehicle button too
  const alsoVehicle = key === 'ready' && o.canStaffAssign;
  return (
    <div className="card">
      <h3>{t('delivery.guide.title')}</h3>
      <ul className="guide">
        {steps.map(([k, done], i) => <li key={k} className={done ? 'done' : i === next ? 'now' : ''}>{t(`delivery.guide.step.${k}`)}</li>)}
      </ul>
      <p className="muted small">{key === null ? t('delivery.guide.now.done') : t(`delivery.guide.now.${key}`)}</p>
      {(action || alsoVehicle) && (
        <p className="guide-go">
          {action && <button className="btn btn-primary" type="button" disabled={busy} onClick={action}>{t(`delivery.guide.go.${key}`)}</button>}
          {alsoVehicle && <> <button className="btn" type="button" disabled={busy} onClick={() => goTo('form-vehicle')}>{t('delivery.guide.go.vehicle')}</button></>}
        </p>
      )}
      {key === 'paid' && <p className="notice small">{t('delivery.guide.waitPay')}</p>}
    </div>
  );
}

// The farmer normally says "ready for pickup". When he has not, staff can do it for him (the audit log records it).
function MarkReady({ o, busy, run }) {
  const { t } = useTranslation();
  return (
    <div className="card">
      <h3>{t('delivery.staff.readyTitle')}</h3>
      <p className="muted small">{t('delivery.staff.readyNote')}</p>
      <button className="btn btn-primary" type="button" disabled={busy}
        onClick={() => { if (window.confirm(t('delivery.staff.readyConfirm'))) run(() => api(`/api/staff/orders/${o.id}/ready`, { method: 'POST', body: {} }), t('delivery.staff.readyOk')); }}>
        {t('delivery.staff.markReady')}
      </button>
    </div>
  );
}

// Step 1: confirm the delivery charge and the dates. Without a charge the buyer cannot pay.
function SetDelivery({ o, busy, run }) {
  const { t } = useTranslation();
  const sh = o.shipment;
  const sug = o.suggestedChargePoisha;                       // null = the route is not supported
  const [charge, setCharge] = useState(o.deliveryChargePoisha != null ? poishaToBdtText(o.deliveryChargePoisha) : sug != null ? poishaToBdtText(sug) : '');
  const days = o.deliverySpeed === 'fast' ? 1 : 3;           // what the buyer chose when ordering
  const [pickup, setPickup] = useState(sh?.pickupDate || todayBd());
  const [delivery, setDelivery] = useState(sh?.deliveryDate || addDays(todayBd(), days));
  const poisha = bdtToPoisha(charge);
  const ok = poisha !== null && pickup && delivery && delivery >= pickup;
  return (
    <form id="form-charge" className="card" onSubmit={(e) => { e.preventDefault(); run(() => api(`/api/staff/orders/${o.id}/delivery`, { method: 'POST', body: { chargePoisha: poisha, pickupDate: pickup, deliveryDate: delivery } }), t('delivery.staff.setOk')); }}>
      <h3>{t('delivery.staff.setTitle')}</h3>
      {o.deliverySpeed && <p className="notice small">{t('delivery.speed.staffNote', { speed: t(`delivery.speed.${o.deliverySpeed}`) })}</p>}
      {o.deliverySpeed === 'fast' && <p className="muted small">{t('delivery.speed.staffFastNote')}</p>}
      <p className="muted small">{sug != null ? t('delivery.staff.suggested', { amount: formatBdt(sug) }) : t('delivery.staff.noRoute')}</p>
      <div className="row">
        <div className="field"><label htmlFor="sd-charge">{t('delivery.staff.chargeBdt')} *</label><input id="sd-charge" inputMode="decimal" value={charge} onChange={(e) => setCharge(e.target.value)} /></div>
        <div className="field"><label htmlFor="sd-pu">{t('delivery.pickupDate')} *</label><input id="sd-pu" type="date" min={todayBd()} value={pickup} onChange={(e) => setPickup(e.target.value)} /></div>
        <div className="field"><label htmlFor="sd-de">{t('delivery.deliveryDate')} *</label><input id="sd-de" type="date" min={pickup} value={delivery} onChange={(e) => setDelivery(e.target.value)} /></div>
      </div>
      {charge !== '' && poisha === null && <p className="error small">{t('payment.admin.amountInvalid')}</p>}
      <p className="muted small">{t('delivery.staff.lockNote')}</p>
      <button className="btn btn-primary" type="submit" disabled={busy || !ok}>{t('delivery.staff.confirmCharge')}</button>
    </form>
  );
}

// Step 3: one of OUR vehicles.
function AssignVehicle({ o, busy, run }) {
  const { t } = useTranslation();
  const [list, setList] = useState([]);
  const [vid, setVid] = useState(o.shipment?.vehicle?.id || '');
  useEffect(() => { api('/api/staff/vehicles').then((d) => setList(d.vehicles.filter((v) => v.active))).catch(() => {}); }, []);
  return (
    <form id="form-vehicle" className="card" onSubmit={(e) => { e.preventDefault(); run(() => api(`/api/staff/orders/${o.id}/vehicle`, { method: 'POST', body: { vehicleId: Number(vid) } }), t('delivery.staff.vehicleOk')); }}>
      <h3>{t('delivery.staff.vehicleTitle')}</h3>
      {list.length === 0 ? <p className="muted">{t('delivery.staff.noVehicles')} <Link className="btn btn-small" to="/staff/vehicles">{t('delivery.vehicles.title')}</Link></p> : (
        <div className="row">
          <select value={vid} onChange={(e) => setVid(e.target.value)} aria-label={t('delivery.vehicle')}>
            <option value="">{t('delivery.staff.chooseVehicle')}</option>
            {list.map((v) => <option key={v.id} value={v.id}>{v.name} · {v.vehicleType} · {v.plate}{v.driverName ? ` · ${v.driverName}` : ''}</option>)}
          </select>
          <button className="btn btn-primary" type="submit" disabled={busy || !vid}>{t('delivery.staff.assign')}</button>
        </div>
      )}
    </form>
  );
}

// Step 4: what was REALLY picked up. Less than ordered = the missing product money goes back to the buyer at once.
function RecordPickup({ o, busy, run }) {
  const { t, i18n } = useTranslation();
  const bn = i18n.language === 'bn';
  const [qty, setQty] = useState(() => Object.fromEntries(o.items.map((i) => [i.id, String(i.quantity)])));
  const [packages, setPackages] = useState(o.shipment?.packageCount || 1);
  const [grade, setGrade] = useState('A');
  const [note, setNote] = useState('');
  const [file, setFile] = useState(null);
  const short = o.items.some((i) => Number(qty[i.id]) < i.quantity);
  const bad = o.items.some((i) => !/^\d{1,9}(\.\d{1,3})?$/.test(qty[i.id] || '') || Number(qty[i.id]) > i.quantity);
  const submit = (e) => {
    e.preventDefault();
    if (short && !window.confirm(t('delivery.staff.shortConfirm'))) return;
    run(() => api(`/api/staff/orders/${o.id}/pickup`, { method: 'POST', body: { packageCount: Number(packages), grade, note: note.trim() || undefined, items: o.items.map((i) => ({ orderItemId: i.id, actualQuantity: qty[i.id] })) }, form: proofForm(file) }), t('delivery.staff.pickupOk'));
  };
  return (
    <form id="form-pickup" className="card" onSubmit={submit}>
      <h3>{t('delivery.staff.pickupTitle')}</h3>
      <div className="table-wrap">
        <table className="order-items">
          <thead><tr><th>{t('orders.crop')}</th><th>{t('delivery.ordered')}</th><th>{t('delivery.picked')}</th></tr></thead>
          <tbody>{o.items.map((i) => (
            <tr key={i.id}>
              <td>{bn ? i.cropNameBn : i.cropNameEn}</td>
              <td>{i.quantity} {t(`units.${i.unit}Short`)}</td>
              <td><input aria-label={`${t('delivery.picked')} ${bn ? i.cropNameBn : i.cropNameEn}`} inputMode="decimal" style={{ width: 90 }} value={qty[i.id]} onChange={(e) => setQty({ ...qty, [i.id]: e.target.value })} /></td>
            </tr>))}</tbody>
        </table>
      </div>
      {short && <p className="notice">{t('delivery.staff.shortNote')}</p>}
      <div className="row">
        <div className="field"><label htmlFor="rp-pk">{t('delivery.pickedPackages')} *</label><input id="rp-pk" type="number" min="1" max="1000" value={packages} onChange={(e) => setPackages(e.target.value)} /></div>
        <div className="field"><label htmlFor="rp-gr">{t('delivery.grade')} *</label>
          <select id="rp-gr" value={grade} onChange={(e) => setGrade(e.target.value)}>{['A', 'B', 'C'].map((g) => <option key={g} value={g}>{t('delivery.gradeValue', { g })}</option>)}</select></div>
      </div>
      <div className="field"><label htmlFor="rp-note">{t('delivery.pickupNote')} ({t('orders.optional')})</label><input id="rp-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></div>
      <PhotoPick label={t('delivery.pickupPhoto')} onFile={setFile} />
      <button className="btn btn-primary" type="submit" disabled={busy || bad || Number(packages) < 1}>{t('delivery.staff.recordPickup')}</button>
    </form>
  );
}

// Step 5: on the way / delivery tried / problem / delivered. "Delivered" needs the recipient's name or a photo and starts the inspection time.
function UpdateShipment({ o, busy, run }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState('in_transit');
  const [note, setNote] = useState('');
  const [recipient, setRecipient] = useState('');
  const [file, setFile] = useState(null);
  const cur = o.shipment.status;
  const options = ['in_transit', 'delivery_attempted', 'delivery_exception', 'delivered'].filter((s) => s !== cur);
  const value = options.includes(status) ? status : options[0];
  const needNote = value === 'delivery_exception';
  const needProof = value === 'delivered';
  const ok = (!needNote || note.trim().length > 0) && (!needProof || recipient.trim().length > 0 || file);
  const submit = (e) => {
    e.preventDefault();
    if (value === 'delivered' && !window.confirm(t('delivery.staff.deliveredConfirm'))) return;
    run(async () => {
      await api(`/api/staff/orders/${o.id}/shipment`, { method: 'POST', body: { status: value, note: note.trim() || undefined, recipientName: recipient.trim() || undefined }, form: proofForm(file) });
      setNote(''); setRecipient(''); setFile(null);
    }, t('delivery.staff.updateOk'));
  };
  return (
    <form id="form-update" className="card" onSubmit={submit}>
      <h3>{t('delivery.staff.updateTitle')}</h3>
      <div className="field"><label htmlFor="us-st">{t('delivery.staff.newStatus')}</label>
        <select id="us-st" value={value} onChange={(e) => setStatus(e.target.value)}>{options.map((s) => <option key={s} value={s}>{t(`delivery.shipment.${s}`)}</option>)}</select></div>
      {needProof && (
        <>
          <div className="field"><label htmlFor="us-rc">{t('delivery.recipient')} {file ? `(${t('orders.optional')})` : '*'}</label><input id="us-rc" maxLength={100} value={recipient} onChange={(e) => setRecipient(e.target.value)} /></div>
          <PhotoPick label={t('delivery.deliveryPhoto')} hint={t('delivery.staff.proofHint')} onFile={setFile} />
        </>
      )}
      <div className="field"><label htmlFor="us-nt">{t('delivery.staff.note')} {needNote ? '*' : `(${t('orders.optional')})`}</label><input id="us-nt" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></div>
      <button className="btn btn-primary" type="submit" disabled={busy || !ok}>{t('delivery.staff.saveStatus')}</button>
    </form>
  );
}

// Our own cost of this delivery (fuel, driver): optional, only to show the delivery profit to the admin.
function TransportCost({ o, busy, run }) {
  const { t } = useTranslation();
  const [v, setV] = useState(o.shipment.transportCostPoisha != null ? poishaToBdtText(o.shipment.transportCostPoisha) : '');
  const p = bdtToPoisha(v);
  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); run(() => api(`/api/staff/orders/${o.id}/transport-cost`, { method: 'POST', body: { costPoisha: p } }), t('delivery.staff.costOk')); }}>
      <h3>{t('delivery.transportCost')}</h3>
      <p className="muted small">{t('delivery.staff.costHint')}</p>
      <div className="row">
        <input inputMode="decimal" value={v} onChange={(e) => setV(e.target.value)} aria-label={t('delivery.transportCost')} placeholder="0" />
        <button className="btn btn-small" type="submit" disabled={busy || p === null}>{t('common.save')}</button>
      </div>
    </form>
  );
}

// The admin closes a complaint: full refund, partial refund, or "no problem found". Closing it also accepts the order, so the farmer can be paid.
function ResolveComplaint({ o, busy, run }) {
  const { t } = useTranslation();
  const c = o.complaint;
  const left = o.payment ? o.subtotalPoisha - (o.payment.refundedProductPoisha || 0) : 0;
  const [res, setRes] = useState('refund');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const poisha = amount.trim() === '' ? null : bdtToPoisha(amount);
  const amountBad = res === 'refund' && amount.trim() !== '' && (poisha === null || poisha < 1 || poisha > left);
  const ready = reason.trim().length >= 3 && !amountBad;
  const submit = (e) => {
    e.preventDefault();
    const msg = res === 'refund' ? t('delivery.complaint.refundConfirm', { amount: formatBdt(poisha ?? left) }) : t('delivery.complaint.rejectConfirm');
    if (!window.confirm(msg)) return;
    run(() => api(`/api/admin/complaints/${c.id}/resolve`, { method: 'POST', body: { resolution: res, reason: reason.trim(), ...(res === 'refund' && poisha ? { amountPoisha: poisha } : {}) } }), t('delivery.complaint.resolvedOk'));
  };
  return (
    <form className="card" onSubmit={submit}>
      <h3>{t('delivery.complaint.resolveTitle')}</h3>
      <div className="field"><label htmlFor="rc-res">{t('delivery.complaint.outcome')}</label>
        <select id="rc-res" value={res} onChange={(e) => setRes(e.target.value)}><option value="refund">{t('delivery.complaint.resolution.refund')}</option><option value="rejected">{t('delivery.complaint.resolution.rejected')}</option></select></div>
      {res === 'refund' && (
        <div className="field"><label htmlFor="rc-am">{t('delivery.complaint.amountBdt')} ({t('orders.optional')})</label>
          <input id="rc-am" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={poishaToBdtText(left)} />
          <small>{t('delivery.complaint.amountHint', { amount: formatBdt(left) })}</small>
          {amountBad && <p className="error small">{t('payment.admin.amountInvalid')}</p>}</div>
      )}
      <div className="field"><label htmlFor="rc-why">{t('delivery.complaint.reason')} *</label><textarea id="rc-why" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
      <p className="muted small">{t('delivery.complaint.resolveHint')}</p>
      <button className="btn btn-primary" type="submit" disabled={busy || !ready}>{t('delivery.complaint.resolve')}</button>
    </form>
  );
}
