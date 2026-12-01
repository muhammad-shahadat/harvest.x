import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage } from '../i18n';
import { formatNumber } from '../format';
import { pingOrders } from './useOrderBadges';

// Module 6: "Add to cart" box on the listing page (approved buyers only). The database decides if the item can really be added
// (stock, minimum, price, suspended account); the checks here only choose which message to show.
export default function AddToCart({ listing: l }) {
  const { t } = useTranslation();
  const [qty, setQty] = useState(String(l.minPurchaseQty));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState(false);

  const unit = t(`units.${l.unit}Short`);
  let blocked = '';
  if (l.askingPricePoisha === null) blocked = t('cart.priceNegotiable');
  else if (l.stockStatus === 'upcoming') blocked = t('cart.upcoming');
  else if (l.stockStatus === 'out_of_stock') blocked = t('cart.notAvailable');

  const add = async (e) => {
    e.preventDefault();
    setBusy(true); setError(''); setAdded(false);
    try {
      await api('/api/cart', { method: 'POST', body: { listingId: l.id, quantity: Number(qty) } });
      setAdded(true); pingOrders();
    } catch (err) { setError(errorMessage(err)); }
    setBusy(false);
  };

  return (
    <div className="card cart-box">
      {blocked ? <p className="notice">{blocked}</p> : (
        <form onSubmit={add}>
          <div className="row">
            <div className="field">
              <label htmlFor="cartqty">{t('cart.quantityFor')} ({unit})</label>
              <input id="cartqty" type="number" inputMode="decimal" min="0" step="any" required value={qty} onChange={(e) => setQty(e.target.value)} />
            </div>
            <button className="btn btn-primary" disabled={busy}>🛒 {busy ? t('cart.adding') : t('cart.add')}</button>
          </div>
          <p className="muted small">{t('listing.minPurchase')}: {formatNumber(l.minPurchaseQty)} {unit}</p>
        </form>
      )}
      {error && <p className="error">{error}</p>}
      {added && <p className="success">{t('cart.added')} <Link to="/cart">{t('cart.viewCart')}</Link></p>}
    </div>
  );
}
