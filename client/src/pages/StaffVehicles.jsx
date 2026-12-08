import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage } from '../i18n';

const empty = { vehicleId: null, name: '', vehicleType: '', plate: '', driverName: '', driverPhone: '', active: true };

// Module 8: HarvestX's OWN vehicles. A simple list: name, type, number plate, driver name + phone, active or not. No driver app, no GPS.
// The driver's phone is for staff only: buyers and farmers never get it.
export default function StaffVehicles() {
  const { t } = useTranslation();
  const [list, setList] = useState(null);
  const [f, setF] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  useEffect(() => { api('/api/staff/vehicles').then((d) => setList(d.vehicles)).catch((e) => setError(errorMessage(e))); }, []);

  const save = async (e) => {
    e.preventDefault();
    setBusy(true); setError(''); setDone('');
    try {
      const d = await api('/api/staff/vehicles', { method: 'POST', body: { ...f, vehicleId: f.vehicleId || undefined } });
      setList(d.vehicles); setF(empty); setDone(t('delivery.vehicles.savedOk'));
    } catch (err) { setError(errorMessage(err)); }
    setBusy(false);
  };
  const edit = (v) => { setF({ vehicleId: v.id, name: v.name, vehicleType: v.vehicleType, plate: v.plate, driverName: v.driverName || '', driverPhone: v.driverPhone || '', active: v.active }); setDone(''); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  return (
    <div>
      <Link className="back" to="/staff/deliveries">← {t('delivery.board.title')}</Link>
      <div className="page-head"><h1>{t('delivery.vehicles.title')}</h1></div>
      <p className="muted">{t('delivery.vehicles.intro')}</p>
      {done && <p className="success">{done}</p>}
      {error && <p className="error">{error}</p>}
      <form className="card" onSubmit={save}>
        <h3>{f.vehicleId ? t('delivery.vehicles.edit') : t('delivery.vehicles.add')}</h3>
        <div className="row">
          <div className="field"><label htmlFor="v-name">{t('delivery.vehicles.name')} *</label><input id="v-name" maxLength={80} value={f.name} onChange={set('name')} /></div>
          <div className="field"><label htmlFor="v-type">{t('delivery.vehicles.type')} *</label><input id="v-type" maxLength={40} value={f.vehicleType} onChange={set('vehicleType')} placeholder={t('delivery.vehicles.typeHint')} /></div>
          <div className="field"><label htmlFor="v-plate">{t('delivery.vehicles.plate')} *</label><input id="v-plate" maxLength={30} value={f.plate} onChange={set('plate')} /></div>
        </div>
        <div className="row">
          <div className="field"><label htmlFor="v-dname">{t('delivery.vehicles.driverName')} *</label><input id="v-dname" maxLength={80} value={f.driverName} onChange={set('driverName')} autoComplete="off" /></div>
          <div className="field"><label htmlFor="v-dphone">{t('delivery.vehicles.driverPhone')} *</label><input id="v-dphone" type="tel" inputMode="tel" maxLength={20} value={f.driverPhone} onChange={set('driverPhone')} placeholder={t('delivery.vehicles.driverPhoneHint')} autoComplete="off" /></div>
        </div>
        <label className="pay-demo-fail"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> {t('delivery.vehicles.active')}</label>
        <div className="my-actions">
          <button className="btn btn-primary" type="submit" disabled={busy || f.name.trim().length < 2 || f.vehicleType.trim().length < 2 || f.plate.trim().length < 2 || f.driverName.trim().length < 2 || f.driverPhone.trim().length < 10}>{t('common.save')}</button>
          {f.vehicleId && <button className="btn" type="button" onClick={() => setF(empty)}>{t('common.cancel')}</button>}
        </div>
      </form>
      {list === null && !error && <p className="loading">{t('common.loading')}</p>}
      {list && list.length === 0 && <div className="empty">{t('delivery.vehicles.empty')}</div>}
      {list && list.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>{t('delivery.vehicles.name')}</th><th>{t('delivery.vehicles.type')}</th><th>{t('delivery.vehicles.plate')}</th><th>{t('delivery.driver')}</th><th></th></tr></thead>
            <tbody>{list.map((v) => (
              <tr key={v.id}>
                <td>{v.name} {!v.active && <span className="badge badge-archived">{t('delivery.vehicles.inactive')}</span>}</td>
                <td>{v.vehicleType}</td><td>{v.plate}</td>
                <td>{v.driverName ? <>{v.driverName}<br /><a className="small" href={`tel:${v.driverPhone}`}>{v.driverPhone}</a></> : <span className="muted">—</span>}</td>
                <td><button className="btn btn-small" onClick={() => edit(v)}>{t('common.edit')}</button></td>
              </tr>))}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}
