import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage } from '../i18n';
import { ORDER_STATUSES, OrderRow } from '../components/OrderBits';

// Module 6: orders the farmer received. Orders waiting for an answer are marked and the menu badge counts them.
export default function FarmerOrders() {
  const { t } = useTranslation();
  const [status, setStatus] = useState('');
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setRows(null);
    api(`/api/farmer/orders${status ? `?status=${status}` : ''}`).then((d) => setRows(d.orders)).catch((e) => setError(errorMessage(e)));
  }, [status]);

  return (
    <div>
      <div className="page-head"><h1>{t('orders.farmerTitle')}</h1></div>
      <div className="tabs order-tabs" role="tablist">
        {['', ...ORDER_STATUSES].map((s) => <button key={s || 'all'} role="tab" aria-selected={status === s} className={`tab ${status === s ? 'on' : ''}`} onClick={() => setStatus(s)}>{s ? t(`orders.status.${s}`) : t('orders.all')}</button>)}
      </div>
      {error && <p className="error">{error}</p>}
      {rows === null && !error && <p className="loading">{t('common.loading')}</p>}
      {rows && rows.length === 0 && <div className="empty"><p>📦 {t('orders.emptyFarmer')}</p></div>}
      {rows && rows.length > 0 && <ul className="inbox">{rows.map((o) => <OrderRow key={o.id} o={o} to={`/farmer/orders/${o.id}`} who="buyer" />)}</ul>}
    </div>
  );
}
