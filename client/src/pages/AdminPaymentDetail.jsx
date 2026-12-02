import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage, formatDate } from '../i18n';
import { formatBdt } from '../format';
import { PaymentBadge, RefundList, bpsText } from '../components/PaymentBits';

// "1250.5" -> 125050 poisha (integers only, never floats). Bangla digits are accepted. Returns null if it is not an amount.
function bdtToPoisha(text) {
  const v = text.trim().replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(v);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
}

// Module 7: one payment for the admin: the money split, the refund history and the refund form.
// The database checks everything again: only a PAID payment, a reason, never more than what is left, race-safe, audited.
export default function AdminPaymentDetail() {
  const { id } = useParams();
  const { t } = useTranslation();
  const [p, setP] = useState(null);
  const [mode, setMode] = useState('full');     // 'full' | 'partial'
  const [amount, setAmount] = useState('');
  const [target, setTarget] = useState('auto');   // which money the refund comes from: auto | product | delivery
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const load = () => api(`/api/admin/payments/${id}`).then((d) => setP(d.payment)).catch((e) => setError(errorMessage(e)));
  useEffect(() => { setP(null); setError(''); load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!p) return error ? <div><p className="error">{error}</p><Link className="back" to="/admin/payments">← {t('payment.admin.backToList')}</Link></div> : <p className="loading">{t('common.loading')}</p>;

  const left = p.amountPoisha - p.refundedPoisha;
  const canRefund = p.status === 'paid' && left > 0;
  const partial = mode === 'partial';
  const poisha = partial ? bdtToPoisha(amount) : left;
  const amountError = partial && amount !== '' && (poisha === null || poisha < 1 ? t('payment.admin.amountInvalid') : poisha > left ? t('payment.admin.amountTooBig') : '');
  const ready = reason.trim().length >= 3 && poisha !== null && poisha >= 1 && poisha <= left;

  const refund = async (e) => {
    e.preventDefault();
    if (!ready || busy) return;
    if (!window.confirm(t('payment.admin.refundConfirm', { amount: formatBdt(poisha) }))) return;
    setBusy(true); setError(''); setDone('');
    try {
      // full = no amount, the database refunds exactly what is left (so a click after a partial refund is still right)
      await api(`/api/admin/payments/${id}/refund`, { method: 'POST', body: { reason: reason.trim(), ...(partial ? { amountPoisha: poisha, target } : {}) } });
      setReason(''); setAmount(''); setTarget('auto'); setMode('full'); setDone(t('payment.admin.refundedOk')); await load();
    } catch (err) { setError(errorMessage(err)); load(); }
    setBusy(false);
  };

  return (
    <div>
      <Link className="back" to="/admin/payments">← {t('payment.admin.backToList')}</Link>
      <div className="page-head"><h1>{t('payment.admin.detailTitle', { no: p.paymentNo })} <PaymentBadge status={p.status} /></h1></div>
      {done && <p className="success">{done}</p>}
      {error && <p className="error">{error}</p>}

      <div className="card">
        <dl className="kv">
          <dt>{t('payment.admin.order')}</dt><dd><Link to={`/admin/orders/${p.orderId}`}>{p.orderNo}</Link></dd>
          <dt>{t('orders.buyer')}</dt><dd>{p.buyerName}</dd>
          <dt>{t('orders.farmer')}</dt><dd>{p.farmerName}</dd>
          <dt>{t('payment.methodLabel')}</dt><dd>{t(`payment.methods.${p.method}`)}</dd>
          <dt>{t('payment.reference')}</dt><dd>{p.reference || '–'}</dd>
          <dt>{t('payment.admin.created')}</dt><dd>{formatDate(p.createdAt)}</dd>
          {p.paidAt && <><dt>{t('payment.paidOn')}</dt><dd>{formatDate(p.paidAt)}</dd></>}
          {p.failedReason && <><dt>{t('payment.admin.failedReason')}</dt><dd>{t(`payment.failedReason.${p.failedReason}`)}</dd></>}
        </dl>
      </div>

      <div className="card">
        <h3>{t('payment.admin.split')}</h3>
        <table className="pay-lines">
          <tbody>
            <tr><th>{t('payment.lines.items')}</th><td>{formatBdt(p.productPoisha)}</td></tr>
            <tr><th>{t('payment.lines.fee')}</th><td>{formatBdt(p.platformFeePoisha)}</td></tr>
            <tr className="pay-total"><th>{t('payment.lines.paid')}</th><td>{formatBdt(p.amountPoisha)}</td></tr>
            <tr><th>{t('payment.admin.commission', { pct: bpsText(p.commissionBps) })}</th><td>{formatBdt(p.commissionPoisha)}</td></tr>
            <tr><th>{t('payment.admin.farmerNet')}</th><td>{formatBdt(p.farmerNetPoisha)}</td></tr>
            <tr><th>{t('payment.lines.refunded')}</th><td>{formatBdt(p.refundedPoisha)}</td></tr>
            <tr><th>{t('payment.admin.farmerOwed')}</th><td>{formatBdt(p.farmerOwedPoisha)}</td></tr>
          </tbody>
        </table>
        <p className="muted small">{t('payment.admin.splitHint')}</p>
      </div>

      <div className="card">
        <h3>{t('payment.admin.refundsTitle')}</h3>
        {p.refunds.length === 0 ? <p className="muted">{t('payment.admin.noRefunds')}</p> : <RefundList refunds={p.refunds} admin />}
      </div>

      {canRefund ? (
        <form className="card pay-form" onSubmit={refund}>
          <h3>{t('payment.admin.refundTitle')}</h3>
          <p className="muted">{t('payment.admin.refundLeft', { amount: formatBdt(left) })}</p>
          <div className="pay-methods" role="radiogroup" aria-label={t('payment.admin.refundTitle')}>
            <label className={`pay-method ${mode === 'full' ? 'on' : ''}`}><input type="radio" name="refund-mode" checked={mode === 'full'} onChange={() => setMode('full')} /><span>{t('payment.admin.refundFull')}</span></label>
            <label className={`pay-method ${mode === 'partial' ? 'on' : ''}`}><input type="radio" name="refund-mode" checked={mode === 'partial'} onChange={() => setMode('partial')} /><span>{t('payment.admin.refundPartial')}</span></label>
          </div>
          {partial && (
            <div className="field">
              <label htmlFor="refund-amount">{t('payment.admin.refundAmount')}</label>
              <input id="refund-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} maxLength={12} />
              {amountError && <span className="error small">{amountError}</span>}
              <label htmlFor="refund-target" style={{ marginTop: 10 }}>{t('payment.admin.refundTarget')}</label>
              <select id="refund-target" value={target} onChange={(e) => setTarget(e.target.value)}>
                {['auto', 'product', 'delivery'].map((x) => <option key={x} value={x}>{t(`payment.admin.target.${x}`)}</option>)}
              </select>
              <small>{t('payment.admin.targetHint')}</small>
            </div>
          )}
          <div className="field">
            <label htmlFor="refund-reason">{t('payment.admin.refundReason')} *</label>
            <textarea id="refund-reason" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <p className="muted small">{t('payment.admin.refundHint')}</p>
          <button className="btn btn-danger" type="submit" disabled={busy || !ready}>{t('payment.admin.refundButton', { amount: ready ? formatBdt(poisha) : '' })}</button>
        </form>
      ) : (
        <div className="card"><p className="muted">{p.status === 'paid' || p.status === 'refunded' ? t('payment.admin.noRefundLeft') : t('payment.admin.refundNotPaid')}</p></div>
      )}
    </div>
  );
}
