import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage } from '../i18n';
import { OrderBody, ReasonBox } from '../components/OrderBits';

// Module 6: admin view of one order. Two actions, both written to the audit log by the database:
// cancel (placed or accepted before the pickup, reason required; the stock goes back). Completing an order is the delivery flow's job (Module 8).
export default function AdminOrderDetail() {
  const { id } = useParams();
  const { t } = useTranslation();
  const [o, setO] = useState(null);
  const [cancelling, setCancelling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const load = () => api(`/api/admin/orders/${id}`).then((d) => setO(d.order)).catch((e) => setError(errorMessage(e)));
  useEffect(() => { setO(null); setError(''); load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (path, body, okKey) => {
    setBusy(true); setError(''); setDone('');
    try { await api(path, { method: 'POST', body }); setCancelling(false); setDone(t(okKey)); await load(); } catch (e) { setError(errorMessage(e)); load(); }
    setBusy(false);
  };

  if (!o) return error ? <div><p className="error">{error}</p><Link className="back" to="/admin/orders">← {t('orders.backToList')}</Link></div> : <p className="loading">{t('common.loading')}</p>;

  return (
    <div>
      <Link className="back" to="/admin/orders">← {t('orders.backToList')}</Link>
      <div className="page-head"><h1>{t('orders.order')} {o.orderNo}</h1></div>
      {done && <p className="success">{done}</p>}
      {error && <p className="error">{error}</p>}
      <OrderBody o={o} admin />
      {(o.status === 'accepted' || o.status === 'completed' || o.canAdminCancel) && (
        <div className="card">
          <div className="my-actions order-actions">
            {o.status !== 'placed' && o.status !== 'rejected' && o.status !== 'cancelled' && <Link className="btn btn-primary" to={`/staff/orders/${o.id}`}>{t('delivery.openDelivery')}</Link>}
            {o.canAdminCancel && <button className="btn btn-danger" disabled={busy} onClick={() => setCancelling(!cancelling)}>{t('orders.adminCancel')}</button>}
          </div>
          <p className="muted small">{t('orders.adminHint')}</p>
        </div>
      )}
      {cancelling && <ReasonBox required danger busy={busy} label={t('orders.cancelReason')} confirmLabel={t('orders.cancelConfirm')} onClose={() => setCancelling(false)} onConfirm={(reason) => run(`/api/admin/orders/${o.id}/cancel`, { reason }, 'orders.cancelledOk')} />}
    </div>
  );
}
