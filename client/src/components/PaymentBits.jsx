// Small pieces shared by the payment pages (Module 7). The payment is a DEMO: no real money, no real gateway.
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { formatBdt, formatNumber } from '../format';
import { formatDate } from '../i18n';

export const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'refunded'];
export const PAYMENT_METHODS = ['bkash', 'nagad', 'card'];

// 500 (basis points) -> "5"; 750 -> "7.5"
export const bpsText = (bps) => formatNumber(bps / 100);

export function PaymentBadge({ status }) {
  const { t } = useTranslation();
  return <span className={`badge badge-pay-${status}`}>{t(`payment.status.${status}`)}</span>;
}

// "Not paid yet" for an accepted order that has no payment. Nothing for other orders.
export function UnpaidBadge() {
  const { t } = useTranslation();
  return <span className="badge badge-pay-unpaid">{t('payment.unpaid')}</span>;
}

// FR-23: show every part of the price before paying. The delivery charge is confirmed by HarvestX staff (Module 8); platform fee and discount stay 0.
export function AmountLines({ product, delivery = 0, fee = 0, total, paid }) {
  const { t } = useTranslation();
  return (
    <table className="pay-lines">
      <tbody>
        <tr><th>{t('payment.lines.items')}</th><td>{formatBdt(product)}</td></tr>
        <tr><th>{t('payment.lines.delivery')}</th><td>{formatBdt(delivery)}</td></tr>
        <tr><th>{t('payment.lines.fee')}</th><td>{formatBdt(fee)}</td></tr>
        <tr><th>{t('payment.lines.discount')}</th><td>{formatBdt(0)}</td></tr>
      </tbody>
      <tfoot><tr><th>{paid ? t('payment.lines.paid') : t('payment.lines.total')}</th><td>{formatBdt(total)}</td></tr></tfoot>
    </table>
  );
}

// Refund lines (amount + date). The REASON is only in the admin data, so the buyer simply does not get one here.
export function RefundList({ refunds, admin }) {
  const { t } = useTranslation();
  if (!refunds || refunds.length === 0) return null;
  return (
    <ul className="pay-refunds">
      {refunds.map((r) => (
        <li key={r.id}>
          <strong>{t('payment.refundLine', { amount: formatBdt(r.amountPoisha), date: formatDate(r.createdAt) })}</strong>
          {(admin || r.kind === 'order_cancelled') && <span className="muted small"> · {t(`payment.refundKind.${r.kind}`)}</span>}
          {admin && r.reason && <span className="muted small" style={{ display: 'block', whiteSpace: 'pre-wrap' }}>{r.reason}{r.actorName ? ` (${r.actorName})` : ''}</span>}
        </li>
      ))}
    </ul>
  );
}

// The payment box on an order page. One component, three views:
//   buyer  -> amount due + "Pay now", or the paid / failed / refunded state with a receipt link
//   farmer -> "You will receive X after commission"
//   admin  -> the full money split + a link to the payment page
export function PaymentCard({ o, role }) {
  const { t } = useTranslation();
  const p = o.payment;

  if (role === 'farmer') {
    const fm = o.farmerMoney;
    if (!fm) return null;
    return (
      <div className="card pay-card">
        <h3>{t('payment.paymentTitle')} {p && <PaymentBadge status={p.status} />}</h3>
        <p className="pay-big">{t('payment.farmerReceive', { net: formatBdt(fm.netPoisha) })}</p>
        <p className="muted small">{t('payment.farmerDetail', { product: formatBdt(o.subtotalPoisha), commission: formatBdt(fm.commissionPoisha), pct: bpsText(fm.commissionBps) })}</p>
        {fm.deductionPoisha > 0 && <p className="muted small">{t('payment.farmerDeduction', { amount: formatBdt(fm.deductionPoisha) })}</p>}
        {o.payout && <p className="muted small"><Link to="/farmer/payouts">{t('payout.status.' + o.payout.status)} · {formatBdt(o.payout.amountPoisha)}</Link></p>}
        <p className="muted small">{p?.status === 'refunded' ? t('payment.farmerRefunded') : fm.paid ? t('payment.farmerPaid') : t('payment.farmerUnpaid')}</p>
      </div>
    );
  }

  if (role === 'admin') {
    if (!p) return o.status === 'accepted' ? <div className="card pay-card"><h3>{t('payment.paymentTitle')} <UnpaidBadge /></h3></div> : null;
    // an operator works with deliveries but never sees money details (the database sends him only the status)
    if (p.commissionBps === undefined) return <div className="card pay-card"><h3>{t('payment.paymentTitle')} <PaymentBadge status={p.status} /></h3></div>;
    return (
      <div className="card pay-card">
        <h3>{t('payment.paymentTitle')} <PaymentBadge status={p.status} /></h3>
        <dl className="kv">
          <dt>{t('payment.methodLabel')}</dt><dd>{t(`payment.methods.${p.method}`)}</dd>
          <dt>{t('payment.lines.paid')}</dt><dd>{formatBdt(p.amountPoisha)}</dd>
          <dt>{t('payment.admin.commission', { pct: bpsText(p.commissionBps) })}</dt><dd>{formatBdt(p.commissionPoisha)}</dd>
          {p.deliveryChargePoisha > 0 && <><dt>{t('payment.lines.delivery')}</dt><dd>{formatBdt(p.deliveryChargePoisha)}</dd></>}
          {p.deductionPoisha > 0 && <><dt>{t('payment.admin.deduction')}</dt><dd>{formatBdt(p.deductionPoisha)}</dd></>}
          <dt>{t('payment.admin.farmerNet')}</dt><dd>{formatBdt(p.farmerOwedPoisha ?? p.farmerNetPoisha)}</dd>
          {p.refundedPoisha > 0 && <><dt>{t('payment.refunded')}</dt><dd>{formatBdt(p.refundedPoisha)}</dd></>}
        </dl>
        <div className="my-actions"><Link className="btn btn-small" to={`/admin/payments/${p.id}`}>{t('payment.admin.openPayment')}</Link></div>
      </div>
    );
  }

  // ---- buyer ----
  if (!p && !o.canPay) {
    if (o.awaitingDeliveryCharge) return <div className="card pay-card"><h3>{t('payment.paymentTitle')}</h3><p className="muted">{t('delivery.awaitingCharge')}</p></div>;
    return o.status === 'placed' ? <div className="card pay-card"><h3>{t('payment.paymentTitle')}</h3><p className="muted">{t('payment.payAfterAccept')}</p></div> : null;
  }
  return (
    <div className="card pay-card">
      <h3>{t('payment.paymentTitle')} {p ? <PaymentBadge status={p.status} /> : <UnpaidBadge />}</h3>
      {p?.status === 'failed' && <p className="error">{t('payment.failedNote')}</p>}
      {o.canPay && (
        <>
          <p className="pay-big">{t('payment.dueAmount')}: <strong>{formatBdt(o.subtotalPoisha + (o.deliveryChargePoisha || 0))}</strong></p>
          <p className="muted small">{t('payment.includesDelivery', { items: formatBdt(o.subtotalPoisha), delivery: formatBdt(o.deliveryChargePoisha || 0) })}</p>
          <p className="muted small">{t('payment.payHint')}</p>
          <div className="my-actions"><Link className="btn btn-gold" to={`/orders/${o.id}/pay`}>{p?.status === 'failed' ? t('payment.payAgain') : t('payment.payNow')}</Link></div>
        </>
      )}
      {p && (p.status === 'paid' || p.status === 'refunded') && (
        <>
          <dl className="kv">
            <dt>{t('payment.lines.paid')}</dt><dd>{formatBdt(p.amountPoisha)}</dd>
            <dt>{t('payment.methodLabel')}</dt><dd>{t(`payment.methods.${p.method}`)}</dd>
            <dt>{t('payment.paidOn')}</dt><dd>{formatDate(p.paidAt)}</dd>
            <dt>{t('payment.reference')}</dt><dd>{p.reference}</dd>
            {p.refundedPoisha > 0 && <><dt>{t('payment.refunded')}</dt><dd>{formatBdt(p.refundedPoisha)}</dd></>}
          </dl>
          <RefundList refunds={p.refunds} />
          <div className="my-actions"><Link className="btn btn-small btn-primary" to={`/orders/${o.id}/receipt`}>{t('payment.viewReceipt')}</Link></div>
        </>
      )}
    </div>
  );
}
