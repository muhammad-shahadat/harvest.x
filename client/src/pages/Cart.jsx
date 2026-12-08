import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api, mediaUrl } from '../api';
import { errorMessage } from '../i18n';
import { formatBdt, formatNumber, pick } from '../format';
import { pingOrders } from '../components/useOrderBadges';

// Module 6: the buyer's cart. It can hold items from several farmers; "Place order" makes one order per farmer.
// The database re-checks every line at that moment, so the messages here are a help, not the rule.
export default function Cart() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [cart, setCart] = useState(null);
  const [addresses, setAddresses] = useState(null);
  const [qty, setQty] = useState({});            // text typed in each quantity box, by listing id
  const [addressId, setAddressId] = useState('');
  const [note, setNote] = useState('');
  const [speed, setSpeed] = useState('slow');      // 'slow' = 3 days, 'fast' = 1 day (DECISIONS #53)
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const show = (c) => {
    setCart(c);
    setQty(Object.fromEntries(c.lines.map((l) => [l.listingId, String(l.quantity)])));
    pingOrders();
  };
  const load = () => api('/api/cart').then((d) => show(d.cart)).catch((e) => setError(errorMessage(e)));

  useEffect(() => {
    load();
    api('/api/addresses').then((d) => {
      setAddresses(d.addresses);
      const def = d.addresses.find((a) => a.isDefault) || d.addresses[0];
      if (def) setAddressId(String(def.id));
    }).catch((e) => setError(errorMessage(e)));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (fn) => {
    setBusy(true); setError('');
    try { await fn(); } catch (e) { setError(errorMessage(e)); load(); }   // reload: the cart may have changed under us
    setBusy(false);
  };
  const update = (l) => act(async () => { const d = await api(`/api/cart/${l.listingId}`, { method: 'PUT', body: { quantity: Number(qty[l.listingId]) } }); show(d.cart); });
  const remove = (l) => act(async () => { const d = await api(`/api/cart/${l.listingId}`, { method: 'DELETE' }); show(d.cart); });
  const place = () => act(async () => {
    const d = await api('/api/orders', { method: 'POST', body: { addressId: Number(addressId), deliverySpeed: speed, ...(note.trim() ? { note: note.trim() } : {}) } });
    pingOrders();
    navigate('/orders', { state: { placed: d.orders.length } });
  });

  if (!cart || !addresses) return error ? <p className="error">{error}</p> : <p className="loading">{t('common.loading')}</p>;

  // group the lines by farmer: each group becomes one order
  const groups = [];
  for (const l of cart.lines) {
    let g = groups.find((x) => x.farmerId === l.farmerId);
    if (!g) { g = { farmerId: l.farmerId, farmerName: l.farmerName, lines: [], total: 0 }; groups.push(g); }
    g.lines.push(l);
    g.total += l.lineTotalPoisha || 0;
  }
  const changed = (l) => Number(qty[l.listingId]) !== Number(l.quantity);

  return (
    <div>
      <div className="page-head"><h1>{t('cart.title')}</h1></div>
      {error && <p className="error">{error}</p>}
      {cart.count === 0 ? (
        <div className="empty">
          <p>🛒 {t('cart.empty')}</p>
          <Link className="btn btn-primary" to="/search">{t('chat.browse')}</Link>
        </div>
      ) : (
        <>
          {cart.problems > 0 && <p className="notice">{t('cart.fixProblems', { n: formatNumber(cart.problems) })}</p>}
          {groups.map((g) => (
            <section className="card cart-group" key={g.farmerId}>
              <h3>{t('cart.fromFarmer', { name: g.farmerName })}</h3>
              {g.lines.map((l) => (
                <div className={`cart-line ${l.issue ? 'has-issue' : ''}`} key={l.id}>
                  {l.thumbnailUrl ? <img className="cart-thumb" src={mediaUrl(l.thumbnailUrl)} alt="" /> : <span className="cart-thumb cart-thumb-empty" aria-hidden="true">🌾</span>}
                  <div className="cart-info">
                    <Link to={`/listings/${l.listingId}`}><strong>{pick(l, 'cropName')}</strong>{l.variety ? ` · ${l.variety}` : ''}</Link>
                    <span className="muted small">
                      {l.unitPricePoisha === null ? t('listing.priceNegotiable') : `${formatBdt(l.unitPricePoisha)} / ${t(`units.${l.unit}Short`)}`}
                      {' · '}{t('cart.inStock', { n: formatNumber(l.quantityAvailable), unit: t(`units.${l.unit}Short`) })}
                    </span>
                    {l.issue && <span className="error small">⚠ {t(`cart.issue.${l.issue}`, { n: formatNumber(l.quantityAvailable), min: formatNumber(l.minPurchaseQty), unit: t(`units.${l.unit}Short`) })}</span>}
                  </div>
                  <div className="cart-qty">
                    <label className="small muted" htmlFor={`q${l.id}`}>{t('cart.quantity')} ({t(`units.${l.unit}Short`)})</label>
                    <input id={`q${l.id}`} type="number" inputMode="decimal" min="0" step="any" value={qty[l.listingId] ?? ''}
                      onChange={(e) => setQty({ ...qty, [l.listingId]: e.target.value })} />
                    <div className="row">
                      {changed(l) && <button className="btn btn-small btn-primary" disabled={busy} onClick={() => update(l)}>{t('cart.update')}</button>}
                      <button className="link-btn small" disabled={busy} onClick={() => remove(l)}>{t('cart.remove')}</button>
                    </div>
                  </div>
                  <strong className="cart-total price">{l.lineTotalPoisha === null ? '—' : formatBdt(l.lineTotalPoisha)}</strong>
                </div>
              ))}
              <p className="cart-sub"><span className="muted">{t('cart.orderTotal')}</span> <strong>{formatBdt(g.total)}</strong></p>
            </section>
          ))}

          <section className="card form-card">
            <h3>{t('cart.deliverTo')}</h3>
            {addresses.length === 0 ? (
              <p className="notice">{t('cart.noAddress')} <Link to="/profile">{t('cart.addAddress')}</Link></p>
            ) : (
              <div className="field">
                <label htmlFor="addr">{t('cart.address')}</label>
                <select id="addr" value={addressId} onChange={(e) => setAddressId(e.target.value)}>
                  {addresses.map((a) => <option key={a.id} value={a.id}>{a.label} — {a.addressLine}, {a.upazilaName}, {a.districtName}</option>)}
                </select>
              </div>
            )}
            <fieldset className="speed-choice">
              <legend>{t('delivery.speed.title')}</legend>
              {['slow', 'fast'].map((v) => (
                <label key={v} className={speed === v ? 'on' : ''}>
                  <input type="radio" name="delivery-speed" value={v} checked={speed === v} onChange={() => setSpeed(v)} />
                  <span>{t(`delivery.speed.${v}`)}</span>
                </label>
              ))}
              {speed === 'fast' && cart.fastExtraPoisha > 0 && <span className="fast-extra">{t('delivery.speed.fastExtra', { amount: formatBdt(cart.fastExtraPoisha) })}</span>}
              <span className="muted small">{t('delivery.speed.chooseNote')}</span>
            </fieldset>
            <div className="field">
              <label htmlFor="note">{t('cart.note')}</label>
              <textarea id="note" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
            <p className="cart-grand"><span>{t('cart.grandTotal')}</span> <strong>{formatBdt(cart.totalPoisha)}</strong></p>
            <p className="muted small">{groups.length > 1 ? t('cart.manyOrders', { n: formatNumber(groups.length) }) : t('cart.oneOrder')} {t('cart.noPaymentYet')}</p>
            <button className="btn btn-gold" disabled={busy || !cart.canCheckout || !addressId || cart.lines.some(changed)} onClick={place}>{busy ? t('common.saving') : t('cart.place')}</button>
            {cart.lines.some(changed) && <p className="muted small">{t('cart.updateFirst')}</p>}
          </section>
        </>
      )}
    </div>
  );
}
