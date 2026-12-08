import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage } from '../i18n';
import { bdtToPoisha, formatBdt, pick, poishaToBdtText } from '../format';

// Module 8: delivery settings (default rate, inspection time, transport deduction) and the delivery rate of each district-to-district route.
// No route row = the default rate. A route marked "closed" cannot be ordered (FR-26).
export default function AdminDelivery() {
  const { t, i18n } = useTranslation();
  const [s, setS] = useState(null);
  const [rate, setRate] = useState('');
  const [hours, setHours] = useState('');
  const [fast, setFast] = useState('');
  const [ded, setDed] = useState('');
  const [routes, setRoutes] = useState(null);
  const [districts, setDistricts] = useState([]);
  const [r, setR] = useState({ pickupDistrictId: '', deliveryDistrictId: '', rate: '', supported: true });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const fill = (x) => { setS(x); setRate(poishaToBdtText(x.defaultRatePoisha)); setHours(String(x.inspectionHours)); setDed(poishaToBdtText(x.transportDeductionPoisha)); setFast(poishaToBdtText(x.fastExtraPoisha)); };
  useEffect(() => {
    api('/api/admin/settings').then((d) => fill(d.settings)).catch((e) => setError(errorMessage(e)));
    api('/api/admin/routes').then((d) => setRoutes(d.routes)).catch((e) => setError(errorMessage(e)));
    api('/api/districts').then((d) => setDistricts(d.districts || [])).catch(() => {});
  }, []);

  const run = async (fn, ok) => { setBusy(true); setError(''); setDone(''); try { await fn(); setDone(ok); } catch (e) { setError(errorMessage(e)); } setBusy(false); };

  const rateP = bdtToPoisha(rate);
  const dedP = bdtToPoisha(ded);
  const fastP = bdtToPoisha(fast);
  const hoursN = /^\d{1,3}$/.test(hours) ? Number(hours) : null;
  const settingsOk = rateP !== null && dedP !== null && fastP !== null && hoursN >= 1 && hoursN <= 720;
  const saveSettings = (e) => {
    e.preventDefault();
    run(async () => { const d = await api('/api/admin/settings/delivery', { method: 'PUT', body: { defaultRatePoisha: rateP, inspectionHours: hoursN, transportDeductionPoisha: dedP, fastExtraPoisha: fastP } }); fill(d.settings); }, t('delivery.admin.settingsSaved'));
  };

  const rp = r.rate.trim() === '' ? null : bdtToPoisha(r.rate);
  const routeOk = r.pickupDistrictId && r.deliveryDistrictId && (r.rate.trim() === '' || rp !== null);
  const saveRoute = (e) => {
    e.preventDefault();
    run(async () => {
      const d = await api('/api/admin/routes', { method: 'POST', body: { pickupDistrictId: Number(r.pickupDistrictId), deliveryDistrictId: Number(r.deliveryDistrictId), ratePoisha: rp ?? undefined, supported: r.supported } });
      setRoutes(d.routes); setR({ ...r, rate: '' });
    }, t('delivery.admin.routeSaved'));
  };
  const editRoute = (x) => { setR({ pickupDistrictId: String(x.pickupDistrictId), deliveryDistrictId: String(x.deliveryDistrictId), rate: x.ratePoisha != null ? poishaToBdtText(x.ratePoisha) : '', supported: x.supported }); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  const dName = (d) => pick(d, 'name');

  return (
    <div>
      <div className="page-head"><h1>{t('delivery.admin.title')}</h1></div>
      {done && <p className="success">{done}</p>}
      {error && <p className="error">{error}</p>}

      <form className="card" onSubmit={saveSettings}>
        <h3>{t('delivery.admin.settingsTitle')}</h3>
        <div className="row">
          <div className="field"><label htmlFor="ds-rate">{t('delivery.admin.defaultRate')}</label><input id="ds-rate" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} /><small>{t('delivery.admin.defaultRateHint')}</small></div>
          <div className="field"><label htmlFor="ds-hours">{t('delivery.admin.inspectionHours')}</label><input id="ds-hours" inputMode="numeric" value={hours} onChange={(e) => setHours(e.target.value)} /><small>{t('delivery.admin.inspectionHint')}</small></div>
          <div className="field"><label htmlFor="ds-ded">{t('delivery.admin.deduction')}</label><input id="ds-ded" inputMode="decimal" value={ded} onChange={(e) => setDed(e.target.value)} /><small>{t('delivery.admin.deductionHint')}</small></div>
          <div className="field"><label htmlFor="ds-fast">{t('delivery.admin.fastExtra')}</label><input id="ds-fast" inputMode="decimal" value={fast} onChange={(e) => setFast(e.target.value)} /><small>{t('delivery.admin.fastExtraHint')}</small></div>
        </div>
        <button className="btn btn-primary" type="submit" disabled={busy || !s || !settingsOk}>{t('common.save')}</button>
      </form>

      <form className="card" onSubmit={saveRoute}>
        <h3>{t('delivery.admin.routeTitle')}</h3>
        <p className="muted small">{t('delivery.admin.routeHint')}</p>
        <div className="row">
          <div className="field"><label htmlFor="rt-from">{t('delivery.admin.from')} *</label>
            <select id="rt-from" value={r.pickupDistrictId} onChange={(e) => setR({ ...r, pickupDistrictId: e.target.value })}><option value="">–</option>{districts.map((d) => <option key={d.id} value={d.id}>{dName(d)}</option>)}</select></div>
          <div className="field"><label htmlFor="rt-to">{t('delivery.admin.to')} *</label>
            <select id="rt-to" value={r.deliveryDistrictId} onChange={(e) => setR({ ...r, deliveryDistrictId: e.target.value })}><option value="">–</option>{districts.map((d) => <option key={d.id} value={d.id}>{dName(d)}</option>)}</select></div>
          <div className="field"><label htmlFor="rt-rate">{t('delivery.admin.routeRate')}</label><input id="rt-rate" inputMode="decimal" value={r.rate} onChange={(e) => setR({ ...r, rate: e.target.value })} placeholder={t('delivery.admin.useDefault')} /></div>
        </div>
        <label className="pay-demo-fail"><input type="checkbox" checked={r.supported} onChange={(e) => setR({ ...r, supported: e.target.checked })} /> {t('delivery.admin.supported')}</label>
        <button className="btn btn-primary" type="submit" disabled={busy || !routeOk}>{t('common.save')}</button>
      </form>

      {routes === null && !error && <p className="loading">{t('common.loading')}</p>}
      {routes && routes.length === 0 && <div className="empty">{t('delivery.admin.noRoutes')}</div>}
      {routes && routes.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>{t('delivery.admin.from')}</th><th>{t('delivery.admin.to')}</th><th>{t('delivery.admin.routeRate')}</th><th></th></tr></thead>
            <tbody>{routes.map((x) => (
              <tr key={x.id}>
                <td>{i18n.language === 'bn' ? x.pickupNameBn : x.pickupNameEn}</td>
                <td>{i18n.language === 'bn' ? x.deliveryNameBn : x.deliveryNameEn}</td>
                <td>{x.supported ? (x.ratePoisha != null ? formatBdt(x.ratePoisha) : t('delivery.admin.useDefault')) : <span className="badge badge-rejected">{t('delivery.admin.closed')}</span>}</td>
                <td><button className="btn btn-small" onClick={() => editRoute(x)}>{t('common.edit')}</button></td>
              </tr>))}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}
