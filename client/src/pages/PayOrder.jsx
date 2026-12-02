import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage } from '../i18n';
import { formatBdt } from '../format';
import { AmountLines, PAYMENT_METHODS } from '../components/PaymentBits';
import { pingOrders } from '../components/useOrderBadges';

// A new key for every NEW payment attempt. The same key is sent again on a double click, so the database
// answers with the same payment instead of paying twice (idempotency).
const newKey = () => crypto.randomUUID();

// Module 7: the DEMO payment page (bKash / Nagad / card look). No real money.
// The boxes for phone number, PIN and card are only for the look: they have no name, are not kept in state and are
// never sent. The request only carries: order, method, idempotency key and the "make it fail" demo switch.
export default function PayOrder() {
  const { id } = useParams();
  const { t } = useTranslation();
  const [o, setO] = useState(null);
  const [method, setMethod] = useState('bkash');
  const [fail, setFail] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [paid, setPaid] = useState(null);       // the successful payment, once done
  const key = useRef(newKey());

  const load = () => api(`/api/orders/${id}`).then((d) => setO(d.order)).catch((e) => setError(errorMessage(e)));
  useEffect(() => { setO(null); setError(''); setPaid(null); load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const pay = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const r = await api(`/api/orders/${id}/pay`, { method: 'POST', body: { method, simulateFailure: fail, idempotencyKey: key.current } });
      setO(r.order);
      if (r.payment.status === 'paid') { setPaid(r.payment); pingOrders(); }
      else { setError(t('payment.failedTryAgain')); key.current = newKey(); }          // a failed payment: the next click is a new attempt
    } catch (e) {
      setError(errorMessage(e));
      load();                                                                         // e.g. paid in another tab: show the real state
    }
    setBusy(false);
  };

  const back = <Link className="back" to={`/orders/${id}`}>← {t('payment.backToOrder')}</Link>;
  if (!o) return error ? <div><p className="error">{error}</p>{back}</div> : <p className="loading">{t('common.loading')}</p>;

  if (paid) {
    return (
      <div>
        <div className="page-head"><h1>{t('payment.payTitle', { no: o.orderNo })}</h1></div>
        <div className="card pay-done">
          <p className="pay-ok" role="status">✔ {t('payment.success')}</p>
          <p className="pay-big">{formatBdt(paid.amountPoisha)} · {t(`payment.methods.${paid.method}`)}</p>
          <p className="muted small">{t('payment.reference')}: {paid.reference}</p>
          <div className="my-actions"><Link className="btn btn-primary" to={`/orders/${id}/receipt`}>{t('payment.viewReceipt')}</Link><Link className="btn" to={`/orders/${id}`}>{t('payment.backToOrder')}</Link></div>
        </div>
      </div>
    );
  }

  if (!o.canPay) {
    const already = o.payment && ['paid', 'refunded'].includes(o.payment.status);
    return (
      <div>
        {back}
        <div className="page-head"><h1>{t('payment.payTitle', { no: o.orderNo })}</h1></div>
        {error && <p className="error">{error}</p>}
        <div className="card"><p>{already ? t('payment.alreadyPaid') : t('payment.cannotPay')}</p>
          {already && o.payment.status === 'paid' && <Link className="btn btn-primary" to={`/orders/${id}/receipt`}>{t('payment.viewReceipt')}</Link>}</div>
      </div>
    );
  }

  const wallet = method !== 'card';
  return (
    <div>
      {back}
      <div className="page-head"><h1>{t('payment.payTitle', { no: o.orderNo })}</h1></div>
      <div className="notice pay-demo" role="note"><strong>{t('payment.demoBanner')}</strong><br />{t('payment.demoNote')}</div>

      <div className="card">
        <h3>{t('payment.dueAmount')}</h3>
        <AmountLines product={o.subtotalPoisha} delivery={o.deliveryChargePoisha || 0} total={o.subtotalPoisha + (o.deliveryChargePoisha || 0)} />
        <p className="muted small">{t('payment.payHint')}</p>
      </div>

      <form className="card pay-form" onSubmit={(e) => { e.preventDefault(); pay(); }} autoComplete="off">
        <h3>{t('payment.method')}</h3>
        <div className="pay-methods" role="radiogroup" aria-label={t('payment.method')}>
          {PAYMENT_METHODS.map((m) => (
            <label key={m} className={`pay-method pay-method-${m} ${method === m ? 'on' : ''}`}>
              <input type="radio" name="pay-method-choice" value={m} checked={method === m} onChange={() => setMethod(m)} />
              <span>{t(`payment.methods.${m}`)}</span>
            </label>
          ))}
        </div>

        {/* Look only: no name, not stored in state, never sent */}
        {wallet ? (
          <div className="pay-fake">
            <div className="field"><label htmlFor="fake-wallet">{t('payment.walletNumber', { method: t(`payment.methods.${method}`) })}</label>
              <input id="fake-wallet" type="tel" inputMode="numeric" autoComplete="off" maxLength={14} placeholder="01XXXXXXXXX" /></div>
            <div className="field"><label htmlFor="fake-pin">{t('payment.pin')}</label>
              <input id="fake-pin" type="password" inputMode="numeric" autoComplete="off" maxLength={6} /></div>
          </div>
        ) : (
          <div className="pay-fake">
            <div className="field"><label htmlFor="fake-card">{t('payment.cardNumber')}</label>
              <input id="fake-card" inputMode="numeric" autoComplete="off" maxLength={19} placeholder="0000 0000 0000 0000" /></div>
            <div className="row">
              <div className="field"><label htmlFor="fake-exp">{t('payment.cardExpiry')}</label><input id="fake-exp" autoComplete="off" maxLength={5} placeholder="MM/YY" /></div>
              <div className="field"><label htmlFor="fake-cvv">{t('payment.cardCvv')}</label><input id="fake-cvv" type="password" inputMode="numeric" autoComplete="off" maxLength={4} /></div>
            </div>
            <div className="field"><label htmlFor="fake-name">{t('payment.cardName')}</label><input id="fake-name" autoComplete="off" maxLength={60} /></div>
          </div>
        )}

        <label className="pay-demo-fail"><input type="checkbox" checked={fail} onChange={(e) => setFail(e.target.checked)} /> {t('payment.simulateFail')}</label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn btn-gold pay-submit" type="submit" disabled={busy}>{busy ? t('payment.paying') : t('payment.payButton', { amount: formatBdt(o.subtotalPoisha) })}</button>
      </form>
    </div>
  );
}
