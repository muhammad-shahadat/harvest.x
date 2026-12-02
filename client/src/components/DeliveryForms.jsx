// Forms for the delivery steps done by the farmer (pickup details + "ready") and the buyer (accept / report a problem). Module 8.
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage, formatDate } from '../i18n';
import { dateOnly } from '../format';
import { PhotoPick, proofForm } from './DeliveryBits';

export const PROBLEM_KINDS = ['missing_quantity', 'wrong_crop', 'damaged', 'spoiled', 'not_as_described'];

// FR-27: where and when HarvestX can collect the crop. "Ready" needs a paid order (the database checks it).
export function PickupForm({ o, onDone }) {
  const { t } = useTranslation();
  const sh = o.shipment;
  const [f, setF] = useState({ location: sh.pickupLocation || '', window: sh.pickupWindow || '', packageCount: sh.packageCount || 1, packagingNote: sh.packagingNote || '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  const save = async (ready) => {
    setBusy(true); setError('');
    try {
      await api(`/api/farmer/orders/${o.id}/pickup`, { method: 'POST', body: { ...f, packageCount: Number(f.packageCount), packagingNote: f.packagingNote || undefined, ready } });
      await onDone(ready ? t('delivery.farmer.readyOk') : t('delivery.farmer.savedOk'));
    } catch (e) { setError(errorMessage(e)); }
    setBusy(false);
  };

  const valid = f.location.trim().length >= 3 && f.window.trim().length >= 2 && Number(f.packageCount) >= 1;
  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); save(false); }}>
      <h3>{t('delivery.farmer.title')}</h3>
      <p className="muted small">{t('delivery.farmer.hint', { date: dateOnly(sh.pickupDate) })}</p>
      <div className="field"><label htmlFor="pk-loc">{t('delivery.farmer.location')} *</label>
        <input id="pk-loc" maxLength={300} value={f.location} onChange={set('location')} placeholder={t('delivery.farmer.locationHint')} /></div>
      <div className="row">
        <div className="field"><label htmlFor="pk-win">{t('delivery.farmer.window')} *</label>
          <input id="pk-win" maxLength={100} value={f.window} onChange={set('window')} placeholder={t('delivery.farmer.windowHint')} /></div>
        <div className="field"><label htmlFor="pk-cnt">{t('delivery.farmer.packages')} *</label>
          <input id="pk-cnt" type="number" min="1" max="1000" inputMode="numeric" value={f.packageCount} onChange={set('packageCount')} /></div>
      </div>
      <div className="field"><label htmlFor="pk-note">{t('delivery.farmer.note')} ({t('orders.optional')})</label>
        <input id="pk-note" maxLength={300} value={f.packagingNote} onChange={set('packagingNote')} /></div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="my-actions">
        <button className="btn" type="submit" disabled={busy || !valid}>{t('delivery.farmer.save')}</button>
        {o.canFarmerReady
          ? <button className="btn btn-primary" type="button" disabled={busy || !valid} onClick={() => save(true)}>{t('delivery.farmer.markReady')}</button>
          : !sh.readyAt && <span className="muted small">{t('delivery.farmer.readyAfterPay')}</span>}
      </div>
    </form>
  );
}

// FR-30: the buyer accepts the delivery, or reports a problem while the inspection time runs.
export function BuyerDeliveryBox({ o, onDone }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState('damaged');
  const [details, setDetails] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sh = o.shipment;

  const run = async (fn) => {
    setBusy(true); setError('');
    try { await fn(); } catch (e) { setError(errorMessage(e)); await onDone(''); }
    setBusy(false);
  };
  const accept = () => {
    if (!window.confirm(t('delivery.buyer.acceptConfirm'))) return;
    run(async () => { await api(`/api/orders/${o.id}/accept-delivery`, { method: 'POST', body: {} }); await onDone(t('delivery.buyer.acceptedOk')); });
  };
  const report = (e) => {
    e.preventDefault();
    run(async () => {
      await api(`/api/orders/${o.id}/report-problem`, { method: 'POST', body: { kind, details: details.trim() }, form: proofForm(file) });
      setOpen(false);
      await onDone(t('delivery.buyer.reportedOk'));
    });
  };

  return (
    <div className="card delivery-decide">
      <h3>{t('delivery.buyer.title')}</h3>
      <p>{t('delivery.buyer.intro')}</p>
      {sh?.inspectionDeadline && <p className="muted small">{t('delivery.buyer.deadline', { when: formatDate(sh.inspectionDeadline) })}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="my-actions">
        {o.canBuyerAccept && <button className="btn btn-primary" disabled={busy} onClick={accept}>{t('delivery.buyer.accept')}</button>}
        {o.canBuyerReport && <button className="btn btn-danger" disabled={busy} onClick={() => setOpen(!open)}>{t('delivery.buyer.report')}</button>}
      </div>
      {!o.canBuyerReport && o.canBuyerAccept && <p className="muted small">{t('delivery.buyer.closedNote')}</p>}
      {open && (
        <form className="reason-box" onSubmit={report}>
          <div className="field"><label htmlFor="pb-kind">{t('delivery.complaint.kindLabel')} *</label>
            <select id="pb-kind" value={kind} onChange={(e) => setKind(e.target.value)}>{PROBLEM_KINDS.map((k) => <option key={k} value={k}>{t(`delivery.complaint.kind.${k}`)}</option>)}</select></div>
          <div className="field"><label htmlFor="pb-details">{t('delivery.complaint.details')} *</label>
            <textarea id="pb-details" rows={4} maxLength={1000} value={details} onChange={(e) => setDetails(e.target.value)} /></div>
          <PhotoPick label={t('delivery.complaint.photo')} onFile={setFile} />
          <p className="muted small">{t('delivery.buyer.reportHint')}</p>
          <div className="row">
            <button className="btn btn-danger btn-small" type="submit" disabled={busy || details.trim().length < 5}>{t('delivery.buyer.sendReport')}</button>
            <button className="btn btn-small" type="button" disabled={busy} onClick={() => setOpen(false)}>{t('common.cancel')}</button>
          </div>
        </form>
      )}
    </div>
  );
}
