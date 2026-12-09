// Small pieces shared by the delivery pages (Module 8): stage badge, delivery card, complaint card, proof photo link + picker.
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchProofUrl } from '../api';
import { formatBdt, formatNumber, dateOnly } from '../format';
import { errorMessage, formatDate } from '../i18n';
import { compressImage } from '../imageTools';

// where an accepted order is, for the staff board (the database works this out: private.delivery_stage)
export const STAGES = ['to_set', 'await_pay', 'to_assign', 'to_pickup', 'on_the_way', 'inspection', 'complaint', 'done'];

export function StageBadge({ stage }) {
  const { t } = useTranslation();
  if (!stage) return null;
  return <span className={`badge badge-stage-${stage}`}>{t(`delivery.stage.${stage}`)}</span>;
}

export function ShipmentBadge({ status }) {
  const { t } = useTranslation();
  if (!status) return null;
  return <span className={`badge badge-ship-${status}`}>{t(`delivery.shipment.${status}`)}</span>;
}

// Opens a proof photo in a new tab. The database decides who may see it; the link lives 60 seconds.
export function ProofButton({ orderId, kind, label }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const open = async () => {
    setBusy(true); setError('');
    try { window.open(await fetchProofUrl(orderId, kind), '_blank', 'noopener'); } catch (e) { setError(errorMessage(e)); }
    setBusy(false);
  };
  return (
    <span>
      <button type="button" className="btn btn-small" disabled={busy} onClick={open}>📷 {label || t('delivery.viewPhoto')}</button>
      {error && <span className="error small"> {error}</span>}
    </span>
  );
}

// A photo picker. The picked file is shrunk first (phone photos are big) and handed to the parent as a FormData ready for api().
export function PhotoPick({ label, hint, onFile, required }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const pick = async (e) => {
    const f = e.target.files?.[0];
    setError('');
    if (!f) { setName(''); onFile(null); return; }
    try {
      const small = await compressImage(f);
      setName(f.name);
      onFile(small);
    } catch (_) { setName(''); onFile(null); setError(t('delivery.photoBad')); }
  };
  return (
    <div className="field">
      <label htmlFor="proof-file">{label}{required ? ' *' : ` (${t('orders.optional')})`}</label>
      <input id="proof-file" type="file" accept="image/jpeg,image/png,image/webp" onChange={pick} />
      {name && <small>{name}</small>}
      {hint && <small>{hint}</small>}
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

// FormData with the picked photo under the key the API route reads ("proof")
export function proofForm(file) {
  if (!file) return undefined;
  const f = new FormData();
  f.set('proof', file, file.name || 'photo.jpg');
  return f;
}

// Six steps. Only "picked up / on the way / delivered" are shipment statuses; "ready" and "vehicle" are facts we already know,
// so the bar moves as soon as the farmer says ready or staff give a vehicle (it used to sit on step 1 until the pickup).
const SHIP_STEPS = ['scheduled', 'ready', 'vehicle', 'picked_up', 'in_transit', 'delivered'];
const stepDone = (s, sh) => ({
  scheduled: true,
  ready: !!sh.readyAt,
  vehicle: !!sh.vehicle,
  picked_up: sh.status !== 'scheduled',
  in_transit: ['in_transit', 'delivery_attempted', 'delivery_exception', 'delivered'].includes(sh.status),
  delivered: sh.status === 'delivered',
})[s];

// The delivery box on an order page. role: buyer | farmer | staff. What each person sees is already decided by the database.
export function DeliveryCard({ o, role }) {
  const { t, i18n } = useTranslation();
  const bn = i18n.language === 'bn';
  const sh = o.shipment;

  if (o.status !== 'accepted' && o.status !== 'completed') return null;
  if (!sh) {
    if (role === 'buyer' && o.awaitingDeliveryCharge) return <div className="card"><h3>{t('delivery.title')}</h3><p className="muted">{t('delivery.awaitingCharge')}</p></div>;
    if (role === 'staff' && o.status === 'accepted') return <div className="card"><h3>{t('delivery.title')}</h3><p className="muted">{t('delivery.notScheduled')}</p></div>;
    return null;
  }
  const now = SHIP_STEPS.findIndex((x) => !stepDone(x, sh));      // first step not done yet (-1 = all done)
  const veh = sh.vehicle;
  const itemName = (id) => { const i = o.items.find((x) => x.id === id); return i ? (bn ? i.cropNameBn : i.cropNameEn) : ''; };
  const unit = (id) => { const i = o.items.find((x) => x.id === id); return i ? t(`units.${i.unit}Short`) : ''; };

  return (
    <div className="card delivery-card">
      <h3>{t('delivery.title')} <ShipmentBadge status={sh.status} /></h3>
      <ol className="ship-steps" aria-label={t('delivery.title')}>
        {SHIP_STEPS.map((s, i) => <li key={s} className={stepDone(s, sh) ? 'done' : i === now ? 'now' : ''}>{t(`delivery.step.${s}`)}</li>)}
      </ol>
      {(sh.status === 'delivery_attempted' || sh.status === 'delivery_exception') && <p className="notice">{t(`delivery.problemNote.${sh.status}`)}</p>}
      <dl className="kv">
        <dt>{t('delivery.pickupDate')}</dt><dd>{dateOnly(sh.pickupDate)}</dd>
        <dt>{t('delivery.deliveryDate')}</dt><dd>{dateOnly(sh.deliveryDate)}</dd>
        {veh && <><dt>{t('delivery.vehicle')}</dt><dd>{veh.name ? `${veh.name} · ` : ''}{veh.type} · {veh.plate}</dd></>}
        {(role === 'staff' || role === 'buyer') && veh?.driverName && <><dt>{t('delivery.driver')}</dt><dd>{veh.driverName}{veh.driverPhone && <> · <a href={`tel:${veh.driverPhone}`}>{veh.driverPhone}</a></>}</dd></>}
        {role !== 'farmer' && o.deliveryChargePoisha != null && <><dt>{t('delivery.charge')}</dt><dd>{formatBdt(o.deliveryChargePoisha)}</dd></>}
        {sh.pickupLocation && <><dt>{t('delivery.pickupPlace')}</dt><dd>{sh.pickupLocation}{sh.pickupWindow ? ` · ${sh.pickupWindow}` : ''}</dd></>}
        {sh.packageCount != null && <><dt>{t('delivery.packages')}</dt><dd>{formatNumber(sh.packageCount)}{sh.packagingNote ? ` · ${sh.packagingNote}` : ''}</dd></>}
        {sh.readyAt && <><dt>{t('delivery.readyAt')}</dt><dd>{formatDate(sh.readyAt)}</dd></>}
        {sh.pickedUpAt && <><dt>{t('delivery.pickedUpAt')}</dt><dd>{formatDate(sh.pickedUpAt)}</dd></>}
        {sh.grade && <><dt>{t('delivery.grade')}</dt><dd>{t('delivery.gradeValue', { g: sh.grade })}</dd></>}
        {sh.pickedPackageCount != null && <><dt>{t('delivery.pickedPackages')}</dt><dd>{formatNumber(sh.pickedPackageCount)}</dd></>}
        {sh.pickupNote && <><dt>{t('delivery.pickupNote')}</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{sh.pickupNote}</dd></>}
        {sh.deliveredAt && <><dt>{t('delivery.deliveredAt')}</dt><dd>{formatDate(sh.deliveredAt)}</dd></>}
        {sh.recipientName && <><dt>{t('delivery.recipient')}</dt><dd>{sh.recipientName}</dd></>}
        {sh.deliveryNote && <><dt>{t('delivery.deliveryNote')}</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{sh.deliveryNote}</dd></>}
        {role === 'staff' && sh.transportCostPoisha != null && <><dt>{t('delivery.transportCost')}</dt><dd>{formatBdt(sh.transportCostPoisha)}</dd></>}
        {sh.inspectionDeadline && o.status === 'accepted' && <><dt>{t('delivery.inspectUntil')}</dt><dd>{formatDate(sh.inspectionDeadline)}</dd></>}
      </dl>

      {sh.items.length > 0 && (
        <div className="table-wrap">
          <table className="order-items">
            <thead><tr><th>{t('orders.crop')}</th><th>{t('delivery.ordered')}</th><th>{t('delivery.picked')}</th></tr></thead>
            <tbody>{sh.items.map((i) => (
              <tr key={i.orderItemId} className={i.actualQuantity < i.orderedQuantity ? 'short' : ''}>
                <td>{itemName(i.orderItemId)}</td>
                <td>{formatNumber(i.orderedQuantity)} {unit(i.orderItemId)}</td>
                <td>{formatNumber(i.actualQuantity)} {unit(i.orderItemId)}</td>
              </tr>))}</tbody>
          </table>
        </div>
      )}
      {sh.items.some((i) => i.actualQuantity < i.orderedQuantity) && role === 'buyer' && <p className="notice">{t('delivery.shortNote')}</p>}

      {(sh.hasPickupProof || sh.hasDeliveryProof) && (
        <div className="my-actions">
          {sh.hasPickupProof && role !== 'buyer' && <ProofButton orderId={o.id} kind="pickup" label={t('delivery.pickupPhoto')} />}
          {sh.hasDeliveryProof && <ProofButton orderId={o.id} kind="delivery" label={t('delivery.deliveryPhoto')} />}
        </div>
      )}

      {sh.events.length > 0 && (
        <details className="ship-history">
          <summary>{t('delivery.history')}</summary>
          <ol className="timeline">
            {sh.events.map((e) => (
              <li key={e.id}>
                <span className="muted small">{formatDate(e.createdAt)}</span>
                <span><ShipmentBadge status={e.toStatus} />{e.actorName ? ` ${e.actorName}` : ''}</span>
                {e.note && <span className="muted small" style={{ whiteSpace: 'pre-wrap' }}>{e.note}</span>}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

// The complaint (one per order). Buyer and staff read the details; the farmer only sees that a problem was reported and how it ended.
export function ComplaintCard({ o, role, children }) {
  const { t } = useTranslation();
  const c = o.complaint;
  if (!c) return null;
  return (
    <div className="card complaint-card">
      <h3>{t('delivery.complaint.title')} <span className={`badge badge-${c.status === 'open' ? 'pending' : 'ok'}`}>{t(`delivery.complaint.status.${c.status}`)}</span></h3>
      <dl className="kv">
        <dt>{t('delivery.complaint.kindLabel')}</dt><dd>{t(`delivery.complaint.kind.${c.kind}`)}</dd>
        <dt>{t('delivery.complaint.reportedOn')}</dt><dd>{formatDate(c.createdAt)}</dd>
        {c.details && <><dt>{t('delivery.complaint.details')}</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{c.details}</dd></>}
        {c.resolution && <><dt>{t('delivery.complaint.outcome')}</dt><dd>{t(`delivery.complaint.resolution.${c.resolution}`)}{c.refundPoisha ? ` · ${formatBdt(c.refundPoisha)}` : ''}</dd></>}
        {c.resolutionReason && <><dt>{t('delivery.complaint.reason')}</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{c.resolutionReason}</dd></>}
      </dl>
      {c.hasPhoto && <div className="my-actions"><ProofButton orderId={o.id} kind="complaint" label={t('delivery.complaint.photo')} /></div>}
      {c.status === 'open' && role === 'farmer' && <p className="muted small">{t('delivery.complaint.farmerNote')}</p>}
      {children}
    </div>
  );
}
