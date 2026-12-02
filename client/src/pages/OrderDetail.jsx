import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useAuth } from '../AuthContext';
import { errorMessage } from '../i18n';
import { OrderBody, ReasonBox } from '../components/OrderBits';
import { pingOrders } from '../components/useOrderBadges';
import { PickupForm, BuyerDeliveryBox } from '../components/DeliveryForms';

// Module 6: one order, for the buyer (/orders/:id) or the farmer (/farmer/orders/:id). Same page, different buttons:
// the database says which actions are allowed (canCancel / canAccept / canReject) and checks them again when clicked.
export default function OrderDetail() {
  const { id } = useParams();
  const { t } = useTranslation();
  const { user } = useAuth();
  const farmer = user.role === 'farmer';
  const [o, setO] = useState(null);
  const [box, setBox] = useState('');          // '' | 'cancel' | 'reject'
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const load = () => api(`/api/orders/${id}`).then((d) => { setO(d.order); pingOrders(); }).catch((e) => setError(errorMessage(e)));
  useEffect(() => { setO(null); setError(''); load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (path, body, okKey) => {
    setBusy(true); setError(''); setDone('');
    try { await api(path, { method: 'POST', body }); setBox(''); setDone(t(okKey)); await load(); } catch (e) { setError(errorMessage(e)); load(); }
    setBusy(false);
  };

  const back = farmer ? '/farmer/orders' : '/orders';
  if (!o) return error ? <div><p className="error">{error}</p><Link className="back" to={back}>← {t('orders.backToList')}</Link></div> : <p className="loading">{t('common.loading')}</p>;

  return (
    <div>
      <Link className="back" to={back}>← {t('orders.backToList')}</Link>
      <div className="page-head"><h1>{t('orders.order')} {o.orderNo}</h1></div>
      {done && <p className="success">{done}</p>}
      {error && <p className="error">{error}</p>}
      <OrderBody o={o} farmer={farmer} />
      {farmer && o.canFarmerPickup && <PickupForm o={o} onDone={async (msg) => { setDone(msg); await load(); }} />}
      {!farmer && (o.canBuyerAccept || o.canBuyerReport) && <BuyerDeliveryBox o={o} onDone={async (msg) => { if (msg) setDone(msg); await load(); }} />}

      {(o.canAccept || o.canReject || o.canCancel) && (
        <div className="card">
          <div className="my-actions order-actions">
            {o.canAccept && <button className="btn btn-primary" disabled={busy} onClick={() => run(`/api/farmer/orders/${o.id}/accept`, {}, 'orders.acceptedOk')}>{t('orders.accept')}</button>}
            {o.canReject && <button className="btn btn-danger" disabled={busy} onClick={() => setBox(box === 'reject' ? '' : 'reject')}>{t('orders.reject')}</button>}
            {o.canCancel && <button className="btn btn-danger" disabled={busy} onClick={() => setBox(box === 'cancel' ? '' : 'cancel')}>{t('orders.cancelOrder')}</button>}
          </div>
          {o.canCancel && <p className="muted small">{t('orders.cancelHint')}</p>}
        </div>
      )}
      {box === 'reject' && <ReasonBox required danger busy={busy} label={t('orders.rejectReason')} confirmLabel={t('orders.rejectConfirm')} onClose={() => setBox('')} onConfirm={(reason) => run(`/api/farmer/orders/${o.id}/reject`, { reason }, 'orders.rejectedOk')} />}
      {box === 'cancel' && <ReasonBox danger busy={busy} label={t('orders.cancelReason')} confirmLabel={t('orders.cancelConfirm')} onClose={() => setBox('')} onConfirm={(reason) => run(`/api/orders/${o.id}/cancel`, reason ? { reason } : {}, 'orders.cancelledOk')} />}
    </div>
  );
}
