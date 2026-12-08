// Small pieces shared by the order pages (buyer, farmer, admin).
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { formatBdt, formatNumber } from '../format';
import { formatDate } from '../i18n';
import { PaymentBadge, UnpaidBadge, PaymentCard } from './PaymentBits';
import { DeliveryCard, ComplaintCard, StageBadge } from './DeliveryBits';

export const ORDER_STATUSES = ['placed', 'accepted', 'completed', 'rejected', 'cancelled'];

export function OrderBadge({ status }) {
  const { t } = useTranslation();
  return <span className={`badge badge-${status}`}>{t(`orders.status.${status}`)}</span>;
}

// "Potato, Tomato +2" (the card carries the crop names as {en, bn})
export function cropsText(lang, o) {
  const names = o.crops.map((c) => (lang === 'bn' ? c.bn : c.en));
  const more = o.itemCount - o.crops.length;
  return names.join(', ') + (more > 0 ? ` +${formatNumber(more)}` : '');
}

// One order as a list row. `who` says which other person to show: 'farmer' (buyer's list), 'buyer' (farmer's list), 'both' (admin).
export function OrderRow({ o, to, who }) {
  const { t, i18n } = useTranslation();
  return (
    <li>
      <Link to={to} className={`inbox-row order-row ${o.unseen || o.needsAction ? 'unread' : ''}`}>
        <span className="order-main">
          <span className="inbox-top">
            <strong>{o.orderNo}</strong>
            <span className="order-badges">
              {o.needsAction && <span className="badge badge-pending">{t('orders.needsAnswer')}</span>}
              {o.unseen && <span className="badge badge-upcoming">{t('orders.updated')}</span>}
              <OrderBadge status={o.status} />
              {o.status === 'accepted' && <StageBadge stage={o.stage} />}
              {o.paymentStatus ? <PaymentBadge status={o.paymentStatus} /> : o.status === 'accepted' && <UnpaidBadge />}
            </span>
          </span>
          <span>{cropsText(i18n.language, o)}</span>
          <span className="muted small">
            {who === 'farmer' && `${t('orders.farmer')}: ${o.farmerName}`}
            {who === 'buyer' && `${t('orders.buyer')}: ${o.buyerName}`}
            {who === 'both' && `${t('orders.buyer')}: ${o.buyerName} · ${t('orders.farmer')}: ${o.farmerName}`}
          </span>
          <span className="inbox-top"><span className="muted small">{formatDate(o.createdAt)}</span><strong className="price">{formatBdt(o.subtotalPoisha)}</strong></span>
        </span>
      </Link>
    </li>
  );
}

// The body of one order: people, items, delivery address, history. Used by the buyer, farmer and admin detail pages.
// No phone number or e-mail is ever in the data (C11), so there is nothing to hide here.
// admin = admin or operator (staff pages), farmer = the farmer's page, neither = the buyer.
export function OrderBody({ o, admin, farmer }) {
  const { t, i18n } = useTranslation();
  const bn = i18n.language === 'bn';
  const lang = (en, bnText) => (bn ? bnText : en);
  return (
    <>
      <div className="card">
        <div className="row"><OrderBadge status={o.status} /><span className="muted">{formatDate(o.createdAt)}</span></div>
        <dl className="kv">
          <dt>{t('orders.buyer')}</dt><dd>{o.buyerName}</dd>
          <dt>{t('orders.farmer')}</dt><dd>{o.farmerName}</dd>
          {o.deliverySpeed && <><dt>{t('orders.speed')}</dt><dd>{t(`delivery.speed.${o.deliverySpeed}`)}</dd></>}
          {o.status === 'completed' && o.acceptedVia && <><dt>{t('delivery.acceptedLabel')}</dt><dd>{t(`delivery.acceptedVia.${o.acceptedVia}`)} · {formatDate(o.acceptedAt)}</dd></>}
          {o.statusReason && <><dt>{t('orders.reason')}</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{o.statusReason}</dd></>}
          {o.buyerNote && <><dt>{t('orders.buyerNote')}</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{o.buyerNote}</dd></>}
        </dl>
      </div>

      <div className="card">
        <h3>{t('orders.items')}</h3>
        <div className="table-wrap">
          <table className="order-items">
            <thead><tr><th>{t('orders.crop')}</th><th>{t('orders.quantity')}</th><th>{t('orders.unitPrice')}</th><th>{t('orders.lineTotal')}</th></tr></thead>
            <tbody>
              {o.items.map((i) => (
                <tr key={i.id}>
                  <td>{lang(i.cropNameEn, i.cropNameBn)}{i.variety ? ` · ${i.variety}` : ''}<br /><span className="muted small">{t('orders.pickupFrom', { place: lang(i.pickupDistrictNameEn, i.pickupDistrictNameBn) })}</span></td>
                  <td>{formatNumber(i.quantity)} {t(`units.${i.unit}Short`)}</td>
                  <td>{formatBdt(i.unitPricePoisha)}</td>
                  <td>{formatBdt(i.lineTotalPoisha)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr><th colSpan={3}>{t('orders.total')}</th><th>{formatBdt(o.subtotalPoisha)}</th></tr>
              {/* the commission HarvestX keeps (5% now). Everybody sees it; it comes out of the farmer's share, not on top of the price (DECISIONS #55) */}
              {o.commission && (
                <tr className="commission">
                  <th colSpan={3}>{t('orders.commission', { pct: formatNumber(o.commission.bps / 100) })}{o.commission.estimate ? ` · ${t('orders.commissionEstimate')}` : ''}</th>
                  <th>{formatBdt(o.commission.poisha)}</th>
                </tr>
              )}
            </tfoot>
          </table>
        </div>
        <p className="muted small">{t('orders.priceNote')}</p>
        {o.commission && !admin && !farmer && <p className="muted small">{t('orders.commissionNote')}</p>}
      </div>

      <PaymentCard o={o} role={admin ? 'admin' : farmer ? 'farmer' : 'buyer'} />
      <DeliveryCard o={o} role={admin ? 'staff' : farmer ? 'farmer' : 'buyer'} />
      <ComplaintCard o={o} role={admin ? 'staff' : farmer ? 'farmer' : 'buyer'} />

      <div className="card">
        <h3>{t('orders.deliverTo')}</h3>
        <p><strong>{o.deliveryLabel}</strong><br />{o.deliveryLine}<br />{lang(o.deliveryUpazilaNameEn, o.deliveryUpazilaNameBn)}, {lang(o.deliveryDistrictNameEn, o.deliveryDistrictNameBn)}</p>
        <p className="muted small">🔒 {t('orders.noContact')}</p>
      </div>

      <div className="card">
        <h3>{t('orders.history')}</h3>
        <ol className="timeline">
          {o.events.map((e) => (
            <li key={e.id}>
              <span className="muted small">{formatDate(e.createdAt)}</span>
              <span><OrderBadge status={e.toStatus} /> {t(`orders.by.${e.actorRole}`)}{admin && e.actorName ? ` (${e.actorName})` : ''}</span>
              {e.reason && <span className="muted small" style={{ whiteSpace: 'pre-wrap' }}>{e.reason}</span>}
            </li>
          ))}
        </ol>
      </div>
    </>
  );
}

// "Write a reason, then confirm" box used for cancel and reject (inline, so it also works well on a phone).
export function ReasonBox({ label, required, confirmLabel, danger, busy, onConfirm, onClose }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const short = required && text.trim().length < 3;
  return (
    <div className="card reason-box">
      <div className="field">
        <label htmlFor="why">{label}{required ? ' *' : ` (${t('orders.optional')})`}</label>
        <textarea id="why" rows={3} maxLength={500} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
      </div>
      <div className="row">
        <button className={`btn btn-small ${danger ? 'btn-danger' : 'btn-primary'}`} disabled={busy || short} onClick={() => onConfirm(text.trim())}>{confirmLabel}</button>
        <button className="btn btn-small" disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
      </div>
      {short && text.length > 0 && <p className="muted small">{t('orders.reasonShort')}</p>}
    </div>
  );
}
