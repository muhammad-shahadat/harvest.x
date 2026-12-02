import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage, formatDate } from '../i18n';
import { formatBdt } from '../format';

export const PAYOUT_STATUSES = ['pending', 'processing', 'paid', 'failed', 'reversed'];

export function PayoutBadge({ status }) {
  const { t } = useTranslation();
  return <span className={`badge badge-payout-${status}`}>{t(`payout.status.${status}`)}</span>;
}

// Module 9 (FR-31): the farmer says WHERE he wants to be paid (bKash / Nagad / bank). The number is kept encrypted; only the last 4 digits come back.
// Any change must be checked by HarvestX again before the next payout.
function DetailsForm({ details, onSaved }) {
  const { t } = useTranslation();
  const [f, setF] = useState({ method: details?.method || 'bkash', accountName: details?.accountName || '', accountNumber: '', bankName: details?.bankName || '', branchName: details?.branchName || '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const bank = f.method === 'bank';

  const save = async (e) => {
    e.preventDefault();
    setBusy(true); setError(''); setDone('');
    try {
      const d = await api('/api/farmer/payout-details', { method: 'PUT', body: { ...f, bankName: bank ? f.bankName : undefined, branchName: bank && f.branchName ? f.branchName : undefined } });
      setF({ ...f, accountNumber: '' }); setDone(t('payout.detailsSaved')); onSaved(d.details);
    } catch (err) { setError(errorMessage(err)); }
    setBusy(false);
  };

  return (
    <form className="card" onSubmit={save} autoComplete="off">
      <h3>{t('payout.detailsTitle')} {details && <span className={`badge ${details.verified ? 'badge-ok' : 'badge-pending'}`}>{details.verified ? t('payout.verified') : t('payout.notVerified')}</span>}</h3>
      <p className="muted small">{t('payout.detailsHint')}</p>
      {details && <p>{t(`payout.methods.${details.method}`)} · {details.accountName} · ••••{details.last4}</p>}
      <div className="field"><label htmlFor="po-m">{t('payout.method')} *</label>
        <select id="po-m" value={f.method} onChange={set('method')}>{['bkash', 'nagad', 'bank'].map((m) => <option key={m} value={m}>{t(`payout.methods.${m}`)}</option>)}</select></div>
      <div className="field"><label htmlFor="po-n">{t('payout.accountName')} *</label><input id="po-n" maxLength={100} value={f.accountName} onChange={set('accountName')} /></div>
      <div className="field"><label htmlFor="po-a">{bank ? t('payout.bankAccount') : t('payout.walletNumber')} *</label>
        <input id="po-a" inputMode="numeric" maxLength={24} autoComplete="off" value={f.accountNumber} onChange={set('accountNumber')} placeholder={details ? t('payout.numberAgain') : bank ? '' : '01XXXXXXXXX'} /></div>
      {bank && (
        <div className="row">
          <div className="field"><label htmlFor="po-b">{t('payout.bankName')} *</label><input id="po-b" maxLength={100} value={f.bankName} onChange={set('bankName')} /></div>
          <div className="field"><label htmlFor="po-br">{t('payout.branchName')} ({t('orders.optional')})</label><input id="po-br" maxLength={100} value={f.branchName} onChange={set('branchName')} /></div>
        </div>
      )}
      {done && <p className="success">{done}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <button className="btn btn-primary" type="submit" disabled={busy || f.accountName.trim().length < 2 || f.accountNumber.trim().length < 6 || (bank && f.bankName.trim().length < 2)}>{t('common.save')}</button>
    </form>
  );
}

// The farmer's settlement: what he sold, what HarvestX keeps, what he gets, and where each payout stands.
export default function FarmerPayouts() {
  const { t } = useTranslation();
  const [d, setD] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { api('/api/farmer/payouts').then(setD).catch((e) => setError(errorMessage(e))); }, []);
  if (!d) return error ? <p className="error">{error}</p> : <p className="loading">{t('common.loading')}</p>;
  const tot = d.totals;

  return (
    <div>
      <div className="page-head"><h1>{t('payout.farmerTitle')}</h1></div>
      <p className="muted">{t('payout.farmerIntro')}</p>
      <div className="stat-grid">
        <div className="stat"><strong>{formatBdt(tot.pendingPoisha)}</strong><span>{t('payout.totals.pending')}</span></div>
        <div className="stat"><strong>{formatBdt(tot.paidPoisha)}</strong><span>{t('payout.totals.paid')}</span></div>
        <div className="stat"><strong>{formatBdt(tot.notYetPayablePoisha)}</strong><span>{t('payout.totals.notYet')}</span></div>
      </div>
      {!d.details && <p className="notice">{t('payout.needDetails')}</p>}
      <DetailsForm key={d.details?.updatedAt || 'new'} details={d.details} onSaved={(details) => setD({ ...d, details })} />

      <h2>{t('payout.settlementTitle')}</h2>
      {d.rows.length === 0 && <div className="empty">{t('payout.empty')}</div>}
      {d.rows.length > 0 && (
        <div className="table-wrap">
          <table className="order-items settle">
            <thead><tr><th>{t('orders.order')}</th><th>{t('payout.sold')}</th><th>{t('payout.commission')}</th><th>{t('payout.refunds')}</th><th>{t('payout.net')}</th><th>{t('payout.statusLabel')}</th></tr></thead>
            <tbody>{d.rows.map((r) => (
              <tr key={r.orderId}>
                <td><Link to={`/farmer/orders/${r.orderId}`}>{r.orderNo}</Link><br /><span className="muted small">{formatDate(r.createdAt)}</span></td>
                <td>{formatBdt(r.orderedValuePoisha)}</td>
                <td>− {formatBdt(r.commissionPoisha + r.deductionPoisha)}</td>
                <td>{r.refundedProductPoisha > 0 ? `− ${formatBdt(r.refundedProductPoisha)}` : '–'}</td>
                <td><strong>{formatBdt(r.netPoisha)}</strong></td>
                <td>{r.payout ? <><PayoutBadge status={r.payout.status} />{r.payout.reference && <><br /><span className="muted small">{r.payout.reference}</span></>}</> : <span className="muted small">{r.orderStatus === 'completed' ? '–' : t('payout.waitingAccept')}</span>}</td>
              </tr>))}</tbody>
          </table>
        </div>
      )}
      <p className="muted small">{t('payout.settlementNote')}</p>
    </div>
  );
}
