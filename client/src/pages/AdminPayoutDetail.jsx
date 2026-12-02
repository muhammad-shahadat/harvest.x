import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage, formatDate } from '../i18n';
import { formatBdt } from '../format';
import { bpsText } from '../components/PaymentBits';
import { PayoutBadge } from './FarmerPayouts';

// What the admin may do next, by the payout's status (the database enforces the same rules again).
const NEXT = { pending: ['processing', 'paid'], processing: ['paid', 'failed'], failed: ['processing', 'paid'], paid: ['reversed'], reversed: [] };

// Module 9: one payout. Check the details, pay outside the system, then record "processing / paid + reference / failed / reversed".
export default function AdminPayoutDetail() {
  const { id } = useParams();
  const { t } = useTranslation();
  const [p, setP] = useState(null);
  const [act, setAct] = useState('');
  const [reference, setReference] = useState('');
  const [reason, setReason] = useState('');
  const [number, setNumber] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const load = () => api(`/api/admin/payouts/${id}`).then((d) => setP(d.payout)).catch((e) => setError(errorMessage(e)));
  useEffect(() => { setP(null); setError(''); setAct(''); setNumber(''); load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!p) return error ? <div><p className="error">{error}</p><Link className="back" to="/admin/payouts">← {t('payout.adminTitle')}</Link></div> : <p className="loading">{t('common.loading')}</p>;
  const det = p.details;
  const options = NEXT[p.status];
  const needRef = act === 'paid';
  const needWhy = act === 'failed' || act === 'reversed';
  const ready = act && (!needRef || reference.trim().length >= 3) && (!needWhy || reason.trim().length >= 3);

  const run = async (fn, ok) => {
    setBusy(true); setError(''); setDone('');
    try { await fn(); setDone(ok); await load(); } catch (e) { setError(errorMessage(e)); load(); }
    setBusy(false);
  };
  const submit = (e) => {
    e.preventDefault();
    if (!ready || !window.confirm(t(`payout.confirm.${act}`, { amount: formatBdt(p.amountPoisha) }))) return;
    run(async () => {
      await api(`/api/admin/payouts/${id}/action`, { method: 'POST', body: { action: act, reference: reference.trim() || undefined, reason: reason.trim() || undefined } });
      setAct(''); setReference(''); setReason('');
    }, t('payout.actionOk'));
  };
  // the full number is shown only after this button; every press is written to the audit log
  const reveal = () => run(async () => { const r = await api(`/api/admin/farmers/${p.farmerId}/payout-number`); setNumber(r.accountNumber); }, t('payout.revealedOk'));
  const verify = (verified) => run(() => api(`/api/admin/farmers/${p.farmerId}/verify-payout-details`, { method: 'POST', body: { verified } }), verified ? t('payout.verifiedOk') : t('payout.unverifiedOk'));

  return (
    <div>
      <Link className="back" to="/admin/payouts">← {t('payout.adminTitle')}</Link>
      <div className="page-head"><h1>{t('payout.detailTitle', { no: p.orderNo })} <PayoutBadge status={p.status} /></h1></div>
      {done && <p className="success">{done}</p>}
      {error && <p className="error">{error}</p>}

      <div className="card">
        <h3>{t('payout.amountTitle')}</h3>
        <p className="pay-big">{formatBdt(p.amountPoisha)}</p>
        <dl className="kv">
          <dt>{t('orders.farmer')}</dt><dd>{p.farmerName}</dd>
          <dt>{t('orders.order')}</dt><dd><Link to={`/staff/orders/${p.orderId}`}>{p.orderNo}</Link></dd>
          <dt>{t('payout.sold')}</dt><dd>{formatBdt(p.orderedValuePoisha)}</dd>
          {p.refundedProductPoisha > 0 && <><dt>{t('payout.refunds')}</dt><dd>− {formatBdt(p.refundedProductPoisha)}</dd></>}
          <dt>{t('payment.admin.commission', { pct: bpsText(p.commissionBps) })}</dt><dd>− {formatBdt(p.commissionPoisha)}</dd>
          {p.deductionPoisha > 0 && <><dt>{t('payment.admin.deduction')}</dt><dd>− {formatBdt(p.deductionPoisha)}</dd></>}
          <dt>{t('payout.farmerGets')}</dt><dd><strong>{formatBdt(p.netPoisha)}</strong></dd>
          {p.reference && <><dt>{t('payment.reference')}</dt><dd>{p.reference}</dd></>}
          {p.paidAt && <><dt>{t('payment.paidOn')}</dt><dd>{formatDate(p.paidAt)}</dd></>}
        </dl>
      </div>

      <div className="card">
        <h3>{t('payout.adminDetailsTitle')} {det ? <span className={`badge ${det.verified ? 'badge-ok' : 'badge-pending'}`}>{det.verified ? t('payout.verified') : t('payout.notVerified')}</span> : <span className="badge badge-rejected">{t('payout.details.missing')}</span>}</h3>
        {!det && <p className="muted">{t('payout.farmerHasNone')}</p>}
        {det && (
          <>
            <dl className="kv">
              <dt>{t('payout.method')}</dt><dd>{t(`payout.methods.${det.method}`)}</dd>
              <dt>{t('payout.accountName')}</dt><dd>{det.accountName}</dd>
              <dt>{t('payout.accountNumber')}</dt><dd>{number ? <strong className="pay-big">{number}</strong> : `••••${det.last4}`}</dd>
              {det.bankName && <><dt>{t('payout.bankName')}</dt><dd>{det.bankName}{det.branchName ? ` · ${det.branchName}` : ''}</dd></>}
            </dl>
            <div className="my-actions">
              {!number && <button className="btn btn-small" disabled={busy} onClick={reveal}>{t('payout.reveal')}</button>}
              {!det.verified && <button className="btn btn-small btn-primary" disabled={busy} onClick={() => verify(true)}>{t('payout.markVerified')}</button>}
              {det.verified && <button className="btn btn-small" disabled={busy} onClick={() => verify(false)}>{t('payout.markUnverified')}</button>}
            </div>
            <p className="muted small">{t('payout.revealNote')}</p>
          </>
        )}
      </div>

      {options.length > 0 && (
        <form className="card" onSubmit={submit}>
          <h3>{t('payout.recordTitle')}</h3>
          <p className="muted small">{t('payout.recordHint')}</p>
          <div className="field"><label htmlFor="pa-act">{t('payout.nextStatus')}</label>
            <select id="pa-act" value={act} onChange={(e) => setAct(e.target.value)}><option value="">{t('payout.choose')}</option>{options.map((a) => <option key={a} value={a}>{t(`payout.action.${a}`)}</option>)}</select></div>
          {needRef && <div className="field"><label htmlFor="pa-ref">{t('payout.referenceLabel')} *</label><input id="pa-ref" maxLength={60} value={reference} onChange={(e) => setReference(e.target.value)} /></div>}
          {needWhy && <div className="field"><label htmlFor="pa-why">{t('delivery.complaint.reason')} *</label><textarea id="pa-why" rows={3} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></div>}
          <button className="btn btn-primary" type="submit" disabled={busy || !ready}>{t('payout.save')}</button>
        </form>
      )}

      <div className="card">
        <h3>{t('orders.history')}</h3>
        <ol className="timeline">{p.events.map((e) => (
          <li key={e.id}>
            <span className="muted small">{formatDate(e.createdAt)}</span>
            <span><PayoutBadge status={e.toStatus} /> {e.actorName || t('payout.bySystem')}</span>
            {(e.reference || e.reason) && <span className="muted small" style={{ whiteSpace: 'pre-wrap' }}>{[e.reference, e.reason && (e.reason === 'ORDER_ACCEPTED' || e.reason === 'NOTHING_TO_PAY' ? t(`payout.reason.${e.reason}`) : e.reason)].filter(Boolean).join(' · ')}</span>}
          </li>))}</ol>
      </div>
    </div>
  );
}
