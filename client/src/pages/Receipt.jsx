import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage, formatDate } from '../i18n';
import { formatBdt, formatNumber } from '../format';
import { RefundList } from '../components/PaymentBits';

// Module 7 (FR-24e): the receipt of a paid order. "Print / Save as PDF" uses the browser print dialog;
// the print style (index.css, "@media print") hides the menu and the buttons, so only the receipt is printed.
// It never shows commission or the farmer's money, and never a phone number or e-mail.
export default function Receipt() {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const bn = i18n.language === 'bn';
  const [r, setR] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => { setR(null); setError(''); api(`/api/orders/${id}/receipt`).then((d) => setR(d.receipt)).catch((e) => setError(errorMessage(e))); }, [id]);

  const back = <Link className="back no-print" to={`/orders/${id}`}>← {t('payment.backToOrder')}</Link>;
  if (!r) return error ? <div><p className="error">{error}</p>{back}</div> : <p className="loading">{t('common.loading')}</p>;

  const { order: o, payment: p } = r;
  return (
    <div>
      {back}
      <div className="receipt card">
        <div className="receipt-head">
          <div><strong className="receipt-brand">HarvestX</strong><h1>{t('payment.receiptTitle')}</h1></div>
          <div className="receipt-no"><strong>{r.receiptNo}</strong><span className="muted small">{formatDate(p.paidAt)}</span></div>
        </div>
        <p className="notice receipt-demo">{t('payment.receiptDemo')}</p>

        <dl className="kv">
          <dt>{t('payment.orderNo')}</dt><dd>{o.orderNo}</dd>
          <dt>{t('orders.buyer')}</dt><dd>{o.buyerName}</dd>
          <dt>{t('orders.farmer')}</dt><dd>{o.farmerName}</dd>
          <dt>{t('payment.methodLabel')}</dt><dd>{t(`payment.methods.${p.method}`)}</dd>
          <dt>{t('payment.reference')}</dt><dd>{p.reference}</dd>
          <dt>{t('payment.status.paid')}</dt><dd>{formatDate(p.paidAt)}</dd>
        </dl>

        <div className="table-wrap">
          <table className="order-items">
            <thead><tr><th>{t('orders.crop')}</th><th>{t('orders.quantity')}</th><th>{t('orders.unitPrice')}</th><th>{t('orders.lineTotal')}</th></tr></thead>
            <tbody>
              {o.items.map((i) => (
                <tr key={i.id}>
                  <td>{bn ? i.cropNameBn : i.cropNameEn}{i.variety ? ` · ${i.variety}` : ''}</td>
                  <td>{formatNumber(i.quantity)} {t(`units.${i.unit}Short`)}</td>
                  <td>{formatBdt(i.unitPricePoisha)}</td>
                  <td>{formatBdt(i.lineTotalPoisha)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <table className="pay-lines receipt-totals">
          <tbody>
            <tr><th>{t('payment.lines.items')}</th><td>{formatBdt(p.productPoisha)}</td></tr>
            <tr><th>{t('payment.lines.delivery')}</th><td>{formatBdt(p.deliveryChargePoisha || 0)}</td></tr>
            <tr><th>{t('payment.lines.fee')}</th><td>{formatBdt(p.platformFeePoisha)}</td></tr>
            <tr><th>{t('payment.lines.discount')}</th><td>{formatBdt(0)}</td></tr>
            <tr className="pay-total"><th>{t('payment.lines.paid')}</th><td>{formatBdt(p.amountPoisha)}</td></tr>
            {p.refundedPoisha > 0 && <tr><th>{t('payment.lines.refunded')}</th><td>− {formatBdt(p.refundedPoisha)}</td></tr>}
            {p.refundedPoisha > 0 && <tr className="pay-total"><th>{t('payment.lines.net')}</th><td>{formatBdt(p.amountPoisha - p.refundedPoisha)}</td></tr>}
          </tbody>
        </table>
        <RefundList refunds={p.refunds} />
        <p className="muted small">{t('payment.payHint')}</p>
      </div>
      <p className="no-print"><button className="btn btn-primary" onClick={() => window.print()}>{t('payment.print')}</button></p>
    </div>
  );
}
