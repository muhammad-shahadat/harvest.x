import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage, formatDate } from '../i18n';
import { formatBdt, formatNumber } from '../format';
import { PayoutBadge, PAYOUT_STATUSES } from './FarmerPayouts';

// Module 9 (FR-32): the queue of farmer payouts. Staff pay OUTSIDE the system (bKash / Nagad / bank) and record it here.
export default function AdminPayouts() {
  const { t } = useTranslation();
  const [status, setStatus] = useState('pending');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [d, setD] = useState(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const url = (before) => {
    const p = new URLSearchParams();
    if (status) p.set('status', status);
    if (q) p.set('q', q);
    if (before) p.set('beforeId', before);
    return `/api/admin/payouts?${p.toString()}`;
  };
  useEffect(() => {
    setD(null); setError('');
    api(url()).then((r) => { setD(r); setMore(r.hasMore); }).catch((e) => setError(errorMessage(e)));
  }, [status, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const loadMore = async () => {
    setBusy(true);
    try { const r = await api(url(d.payouts[d.payouts.length - 1].id)); setD({ ...d, payouts: [...d.payouts, ...r.payouts] }); setMore(r.hasMore); } catch (e) { setError(errorMessage(e)); }
    setBusy(false);
  };
  const counts = d?.counts || {};

  return (
    <div>
      <div className="page-head"><h1>{t('payout.adminTitle')}</h1><Link className="btn btn-small" to="/admin/income">{t('income.title')}</Link></div>
      <p className="muted">{t('payout.adminIntro')}</p>
      {d && (
        <div className="stat-grid pay-totals">
          <div className="stat"><strong>{formatBdt(d.totals.toPayPoisha)}</strong><span>{t('payout.totals.toPay')}</span></div>
          <div className="stat"><strong>{formatBdt(d.totals.paidPoisha)}</strong><span>{t('payout.totals.paid')}</span></div>
        </div>
      )}
      <form className="toolbar" role="search" onSubmit={(e) => { e.preventDefault(); setQ(text.trim()); }}>
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder={t('payout.searchPlaceholder')} aria-label={t('payout.searchPlaceholder')} maxLength={80} />
        <button className="btn btn-primary btn-small" type="submit">{t('orders.search')}</button>
        {q && <button className="btn btn-small" type="button" onClick={() => { setText(''); setQ(''); }}>{t('orders.clear')}</button>}
      </form>
      <div className="tabs order-tabs" role="tablist">
        {PAYOUT_STATUSES.map((s) => <button key={s} role="tab" aria-selected={status === s} className={`tab ${status === s ? 'on' : ''}`} onClick={() => setStatus(s)}>{t(`payout.status.${s}`)} ({formatNumber(counts[s] || 0)})</button>)}
      </div>
      {error && <p className="error">{error}</p>}
      {!d && !error && <p className="loading">{t('common.loading')}</p>}
      {d && d.payouts.length === 0 && <div className="empty">{q ? t('orders.noMatch') : t('payout.emptyAdmin')}</div>}
      {d && d.payouts.length > 0 && (
        <ul className="inbox">{d.payouts.map((p) => (
          <li key={p.id}>
            <Link to={`/admin/payouts/${p.id}`} className="inbox-row order-row">
              <span className="order-main">
                <span className="inbox-top"><strong>{p.farmerName}</strong><span className="order-badges"><PayoutBadge status={p.status} />
                  {p.detailsStatus !== 'verified' && <span className="badge badge-pending">{t(`payout.details.${p.detailsStatus}`)}</span>}</span></span>
                <span className="muted small">{p.orderNo}{p.method ? ` · ${t(`payout.methods.${p.method}`)} ••••${p.last4}` : ''}{p.reference ? ` · ${p.reference}` : ''}</span>
                <span className="inbox-top"><span className="muted small">{formatDate(p.paidAt || p.createdAt)}</span><strong className="price">{formatBdt(p.amountPoisha)}</strong></span>
              </span>
            </Link>
          </li>))}
        </ul>
      )}
      {more && <p className="center"><button className="btn" disabled={busy} onClick={loadMore}>{busy ? t('common.loading') : t('orders.loadMore')}</button></p>}
    </div>
  );
}
