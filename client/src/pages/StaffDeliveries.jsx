import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useAuth } from '../AuthContext';
import { errorMessage } from '../i18n';
import { formatNumber } from '../format';
import { OrderRow } from '../components/OrderBits';
import { STAGES } from '../components/DeliveryBits';

// Module 8: the delivery board for HarvestX staff (admin and operator). One tab per stage, so "what must I do now" is one click.
export default function StaffDeliveries() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const [stage, setStage] = useState('to_set');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [rows, setRows] = useState(null);
  const [counts, setCounts] = useState({});
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const url = (before) => {
    const p = new URLSearchParams();
    if (stage) p.set('stage', stage);
    if (q) p.set('q', q);
    if (before) p.set('beforeId', before);
    return `/api/staff/deliveries?${p.toString()}`;
  };
  useEffect(() => {
    setRows(null); setError('');
    api(url()).then((d) => { setRows(d.orders); setCounts(d.counts || {}); setMore(d.hasMore); }).catch((e) => setError(errorMessage(e)));
  }, [stage, q]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadMore = async () => {
    setBusy(true);
    try { const d = await api(url(rows[rows.length - 1].id)); setRows([...rows, ...d.orders]); setMore(d.hasMore); } catch (e) { setError(errorMessage(e)); }
    setBusy(false);
  };

  return (
    <div>
      <div className="page-head"><h1>{t('delivery.board.title')}</h1><span className="row"><Link className="btn btn-small" to="/staff/vehicles">{t('delivery.vehicles.title')}</Link>{user.role === 'admin' && <Link className="btn btn-small" to="/admin/delivery">{t('delivery.admin.title')}</Link>}</span></div>
      <form className="toolbar" role="search" onSubmit={(e) => { e.preventDefault(); setQ(text.trim()); }}>
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder={t('orders.searchPlaceholder')} aria-label={t('orders.searchPlaceholder')} maxLength={80} />
        <button className="btn btn-primary btn-small" type="submit">{t('orders.search')}</button>
        {q && <button className="btn btn-small" type="button" onClick={() => { setText(''); setQ(''); }}>{t('orders.clear')}</button>}
      </form>
      <div className="tabs order-tabs" role="tablist">
        {STAGES.map((s) => (
          <button key={s} role="tab" aria-selected={stage === s} className={`tab ${stage === s ? 'on' : ''}`} onClick={() => setStage(s)}>{t(`delivery.stage.${s}`)} ({formatNumber(counts[s] || 0)})</button>
        ))}
      </div>
      <p className="muted small">{t(`delivery.board.hint.${stage}`)}</p>
      {error && <p className="error">{error}</p>}
      {rows === null && !error && <p className="loading">{t('common.loading')}</p>}
      {rows && rows.length === 0 && <div className="empty">{q ? t('orders.noMatch') : t('delivery.board.empty')}</div>}
      {rows && rows.length > 0 && <ul className="inbox">{rows.map((o) => <OrderRow key={o.id} o={o} to={`/staff/orders/${o.id}`} who="both" />)}</ul>}
      {more && <p className="center"><button className="btn" disabled={busy} onClick={loadMore}>{busy ? t('common.loading') : t('orders.loadMore')}</button></p>}
    </div>
  );
}
