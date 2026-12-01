import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage } from '../i18n';
import { formatNumber } from '../format';
import { ORDER_STATUSES, OrderRow } from '../components/OrderBits';

// Module 6: buyer's list of orders (newest first). Orders whose status changed since the buyer last looked are marked "Updated".
export default function MyOrders() {
  const { t } = useTranslation();
  const { state } = useLocation();
  const [status, setStatus] = useState('');
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setRows(null);
    api(`/api/orders${status ? `?status=${status}` : ''}`).then((d) => setRows(d.orders)).catch((e) => setError(errorMessage(e)));
  }, [status]);

  return (
    <div>
      <div className="page-head"><h1>{t('orders.myTitle')}</h1></div>
      {state?.placed > 0 && <p className="success">{t('orders.placedOk', { n: formatNumber(state.placed) })}</p>}
      <div className="tabs order-tabs" role="tablist">
        {['', ...ORDER_STATUSES].map((s) => <button key={s || 'all'} role="tab" aria-selected={status === s} className={`tab ${status === s ? 'on' : ''}`} onClick={() => setStatus(s)}>{s ? t(`orders.status.${s}`) : t('orders.all')}</button>)}
      </div>
      {error && <p className="error">{error}</p>}
      {rows === null && !error && <p className="loading">{t('common.loading')}</p>}
      {rows && rows.length === 0 && (
        <div className="empty"><p>📦 {t('orders.emptyBuyer')}</p><Link className="btn btn-primary" to="/search">{t('chat.browse')}</Link></div>
      )}
      {rows && rows.length > 0 && <ul className="inbox">{rows.map((o) => <OrderRow key={o.id} o={o} to={`/orders/${o.id}`} who="farmer" />)}</ul>}
    </div>
  );
}
