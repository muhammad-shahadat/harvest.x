import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage, formatDate } from '../i18n';
import { formatBdt, formatNumber } from '../format';
import { PAYMENT_STATUSES, PaymentBadge, bpsText } from '../components/PaymentBits';

// Bangla digits typed by the admin are turned into 0-9 before checking
const asciiDigits = (s) => s.replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));

// The commission the platform keeps from the farmer's product value. Only NEW payments use a changed value.
function CommissionBox() {
  const { t } = useTranslation();
  const [s, setS] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  useEffect(() => { api('/api/admin/settings').then((d) => { setS(d.settings); setText(String(d.settings.commissionBps / 100)); }).catch((e) => setError(errorMessage(e))); }, []);

  const save = async (e) => {
    e.preventDefault();
    setError(''); setDone('');
    const v = asciiDigits(text.trim());
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(v) || Number(v) > 50) { setError(t('payment.admin.commissionInvalid')); return; }
    setBusy(true);
    try { const d = await api('/api/admin/settings/commission', { method: 'PUT', body: { commissionPercent: v } }); setS(d.settings); setText(String(d.settings.commissionBps / 100)); setDone(t('payment.admin.commissionSaved')); } catch (err) { setError(errorMessage(err)); }
    setBusy(false);
  };

  return (
    <form className="card commission-box" onSubmit={save}>
      <h3>{t('payment.admin.commissionTitle')}{s && <> · <span className="price">{bpsText(s.commissionBps)}%</span></>}</h3>
      <div className="row">
        <div className="field">
          <label htmlFor="commission">{t('payment.admin.commissionLabel')}</label>
          <input id="commission" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} maxLength={5} />
        </div>
        <button className="btn btn-primary btn-small" type="submit" disabled={busy || !s}>{t('payment.admin.commissionSave')}</button>
      </div>
      <p className="muted small">{t('payment.admin.commissionHint')}{s?.updatedByName ? ` ${t('payment.admin.commissionBy', { name: s.updatedByName })}` : ''}</p>
      {error && <p className="error">{error}</p>}
      {done && <p className="success">{done}</p>}
    </form>
  );
}

// Module 7: the admin sees ALL payments, the 4 totals, and can open one to refund it.
export default function AdminPayments() {
  const { t } = useTranslation();
  const [status, setStatus] = useState('');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [rows, setRows] = useState(null);
  const [counts, setCounts] = useState({});
  const [totals, setTotals] = useState(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const url = (before) => {
    const p = new URLSearchParams();
    if (status) p.set('status', status);
    if (q) p.set('q', q);
    if (before) p.set('beforeId', before);
    const s = p.toString();
    return `/api/admin/payments${s ? `?${s}` : ''}`;
  };

  useEffect(() => {
    setRows(null); setError('');
    api(url()).then((d) => { setRows(d.payments); setCounts(d.counts || {}); setTotals(d.totals); setMore(d.hasMore); }).catch((e) => setError(errorMessage(e)));
  }, [status, q]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadMore = async () => {
    setBusy(true);
    try { const d = await api(url(rows[rows.length - 1].id)); setRows([...rows, ...d.payments]); setMore(d.hasMore); } catch (e) { setError(errorMessage(e)); }
    setBusy(false);
  };

  const total = PAYMENT_STATUSES.reduce((s, k) => s + (counts[k] || 0), 0);

  return (
    <div>
      <div className="page-head"><h1>{t('payment.admin.title')}</h1></div>
      <p className="notice pay-demo">{t('payment.demoBanner')}</p>

      {totals && (
        <>
          <div className="stat-grid pay-totals">
            <div className="stat"><strong>{formatBdt(totals.collectedPoisha)}</strong><span>{t('payment.admin.collected')}</span></div>
            <div className="stat"><strong>{formatBdt(totals.refundedPoisha)}</strong><span>{t('payment.admin.refundedTotal')}</span></div>
            <div className="stat stat-alert"><strong>{formatBdt(totals.platformIncomePoisha)}</strong><span>{t('payment.admin.platformIncome')}</span></div>
            <div className="stat"><strong>{formatBdt(totals.owedToFarmersPoisha)}</strong><span>{t('payment.admin.owedToFarmers')}</span></div>
          </div>
          <p className="muted small">{t('payment.admin.totalsHint')}</p>
        </>
      )}

      <CommissionBox />

      <form className="toolbar" role="search" onSubmit={(e) => { e.preventDefault(); setQ(text.trim()); }}>
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder={t('payment.admin.searchPlaceholder')} aria-label={t('payment.admin.searchPlaceholder')} maxLength={80} />
        <button className="btn btn-primary btn-small" type="submit">{t('orders.search')}</button>
        {q && <button className="btn btn-small" type="button" onClick={() => { setText(''); setQ(''); }}>{t('orders.clear')}</button>}
      </form>
      <div className="tabs order-tabs" role="tablist">
        <button role="tab" aria-selected={status === ''} className={`tab ${status === '' ? 'on' : ''}`} onClick={() => setStatus('')}>{t('orders.all')} ({formatNumber(total)})</button>
        {PAYMENT_STATUSES.map((s) => <button key={s} role="tab" aria-selected={status === s} className={`tab ${status === s ? 'on' : ''}`} onClick={() => setStatus(s)}>{t(`payment.status.${s}`)} ({formatNumber(counts[s] || 0)})</button>)}
      </div>

      {error && <p className="error">{error}</p>}
      {rows === null && !error && <p className="loading">{t('common.loading')}</p>}
      {rows && rows.length === 0 && <div className="empty">{q ? t('payment.admin.noMatch') : t('payment.admin.empty')}</div>}
      {rows && rows.length > 0 && (
        <ul className="inbox">
          {rows.map((p) => (
            <li key={p.id}>
              <Link to={`/admin/payments/${p.id}`} className="inbox-row order-row">
                <span className="order-main">
                  <span className="inbox-top"><strong>{p.paymentNo} · {p.orderNo}</strong><span className="order-badges"><PaymentBadge status={p.status} /></span></span>
                  <span className="muted small">{t('orders.buyer')}: {p.buyerName} · {t('orders.farmer')}: {p.farmerName}</span>
                  <span className="muted small">{t(`payment.methods.${p.method}`)} · {formatDate(p.paidAt || p.createdAt)}{p.refundedPoisha > 0 ? ` · ${t('payment.refunded')} ${formatBdt(p.refundedPoisha)}` : ''}</span>
                  <span className="inbox-top"><span className="muted small">{t('payment.admin.commissionShort')} {formatBdt(p.commissionPoisha)}</span><strong className="price">{formatBdt(p.amountPoisha)}</strong></span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {more && <p className="center"><button className="btn" disabled={busy} onClick={loadMore}>{busy ? t('common.loading') : t('orders.loadMore')}</button></p>}
    </div>
  );
}
