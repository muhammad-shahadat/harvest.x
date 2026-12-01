// Numbers for the menu badges: unread order news (farmer = new orders, buyer = status changes) and cart lines (buyer).
// Refreshes every 30 s, when the page changes, and when a page fires the window event "hx-orders"
// (cart changes, order actions) so the badge never lags behind what the person just did.
import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { api } from '../api';

export default function useOrderBadges(enabled) {
  const [n, setN] = useState({ unread: 0, cart: 0 });
  const { pathname } = useLocation();
  useEffect(() => {
    if (!enabled) { setN({ unread: 0, cart: 0 }); return undefined; }
    let alive = true;
    const load = () => api('/api/orders/unread').then((d) => alive && setN({ unread: d.unread, cart: d.cart })).catch(() => {});
    load();
    const timer = setInterval(load, 30000);
    window.addEventListener('hx-orders', load);
    return () => { alive = false; clearInterval(timer); window.removeEventListener('hx-orders', load); };
  }, [enabled, pathname]);
  return n;
}

// Tell the menu to refresh its badges now.
export const pingOrders = () => window.dispatchEvent(new Event('hx-orders'));
