import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage } from '../i18n';
import { formatNumber } from '../format';
import { ORDER_STATUSES, OrderRow } from '../components/OrderBits';

// Module 6: the admin sees ALL orders. Filter by status, search by order number or by buyer / farmer name. Names only, no contact data.
export default function AdminOrders() {
  const { t } = useTranslation();
  const [status, setStatus] = useState('');
  const [text, setText] = useState('');       // what is typed
  const [q, setQ] = useState('');             // what is searched (set on submit)
  const [rows, setRows] = useState(null);
  const [counts, setCounts] = useState({});
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const url = (before) => {
    const p = new URLSearchParams();
    if (status) p.set('status', status);
    if (q) p.set('q', q);
    if (before) p.set('beforeId', before);
    const s = p.toString();
    return `/api/admin/orders${s ? `?${s}` : ''}`;
  };

  useEffect(() => {
    setRows(null); setError('');
    api(url()).then((d) => { setRows(d.orders); setCounts(d.counts || {}); setMore(d.hasMore); }).catch((e) => setError(errorMessage(e)));
  }, [status, q]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadMore = async () => {
    setBusy(true);
    try { const d = await api(url(rows[rows.length - 1].id)); setRows([...rows, ...d.orders]); setMore(d.hasMore); } catch (e) { setError(errorMessage(e)); }
    setBusy(false);
  };

  const total = ORDER_STATUSES.reduce((s, k) => s + (counts[k] || 0), 0);

  return (
    <div>
      <div className="page-head"><h1>{t('orders.adminTitle')}</h1></div>
      <form className="toolbar" role="search" onSubmit={(e) => { e.preventDefault(); setQ(text.trim()); }}>
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder={t('orders.searchPlaceholder')} aria-label={t('orders.searchPlaceholder')} maxLength={80} />
        <button className="btn btn-primary btn-small" type="submit">{t('orders.search')}</button>
        {q && <button className="btn btn-small" type="button" onClick={() => { setText(''); setQ(''); }}>{t('orders.clear')}</button>}
      </form>
      <div className="tabs order-tabs" role="tablist">
        <button role="tab" aria-selected={status === ''} className={`tab ${status === '' ? 'on' : ''}`} onClick={() => setStatus('')}>{t('orders.all')} ({formatNumber(total)})</button>
        {ORDER_STATUSES.map((s) => <button key={s} role="tab" aria-selected={status === s} className={`tab ${status === s ? 'on' : ''}`} onClick={() => setStatus(s)}>{t(`orders.status.${s}`)} ({formatNumber(counts[s] || 0)})</button>)}
      </div>
      {error && <p className="error">{error}</p>}
      {rows === null && !error && <p className="loading">{t('common.loading')}</p>}
      {rows && rows.length === 0 && <div className="empty">{q ? t('orders.noMatch') : t('orders.emptyAdmin')}</div>}
      {rows && rows.length > 0 && <ul className="inbox">{rows.map((o) => <OrderRow key={o.id} o={o} to={`/admin/orders/${o.id}`} who="both" />)}</ul>}
      {more && <p className="center"><button className="btn" disabled={busy} onClick={loadMore}>{busy ? t('common.loading') : t('orders.loadMore')}</button></p>}
    </div>
  );
}
