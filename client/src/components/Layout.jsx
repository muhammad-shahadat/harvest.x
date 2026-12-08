import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../AuthContext';
import { setLanguage } from '../i18n';
import { api } from '../api';
import { formatNumber } from '../format';
import useUnread from './useUnread';
import useOrderBadges from './useOrderBadges';

export default function Layout({ children }) {
  const { t, i18n } = useTranslation();
  const { user, logout, refresh } = useAuth();
  const navigate = useNavigate();
  const canChat = !!user && ['farmer', 'buyer'].includes(user.role);
  const unread = useUnread(canChat);
  const badges = useOrderBadges(canChat);   // farmer: new orders, buyer: status news + cart lines

  const switchLanguage = async () => {
    const next = i18n.language === 'bn' ? 'en' : 'bn';
    setLanguage(next);
    if (user) {
      try {
        await api('/api/me', { method: 'PATCH', body: { preferredLanguage: next } });
        await refresh(); // keep the in-app copy of the user in step with the server
      } catch (_) { /* not important */ }
    }
  };

  const isStaff = user?.role === 'admin' || user?.role === 'operator';   // many links: the tools (language, logout) move up beside the logo
  const onLogout = async () => { await logout(); navigate('/login'); };

  return (
    <div className="app">
      <header className={`nav${isStaff ? ' nav-staff' : ''}`}>
        <Link to="/" className="brand">
          <svg viewBox="0 0 32 32" aria-hidden="true" fill="#d49a2a"><path d="M16 30V10" stroke="#d49a2a" strokeWidth="2" strokeLinecap="round" /><ellipse cx="16" cy="6" rx="2.6" ry="4.6" /><ellipse cx="11" cy="11.5" rx="2.4" ry="4.2" transform="rotate(-35 11 11.5)" /><ellipse cx="21" cy="11.5" rx="2.4" ry="4.2" transform="rotate(35 21 11.5)" /><ellipse cx="11.5" cy="18.5" rx="2.4" ry="4.2" transform="rotate(-35 11.5 18.5)" /><ellipse cx="20.5" cy="18.5" rx="2.4" ry="4.2" transform="rotate(35 20.5 18.5)" /></svg>
          HarvestX
        </Link>
        <nav className="nav-links">
          {(!user || ['general_user', 'farmer', 'buyer'].includes(user.role)) && <Link to="/search">{t('nav.search')}</Link>}
          {user?.role === 'farmer' && <Link to="/farmer/listings">{t('nav.myListings')}</Link>}
          {canChat && <Link to="/messages">{t('nav.messages')}{unread > 0 && <span className="count-badge" aria-label={t('chat.unreadBadge', { n: formatNumber(unread) })}>{formatNumber(unread)}</span>}</Link>}
          {user?.role === 'buyer' && <Link to="/cart">{t('nav.cart')}{badges.cart > 0 && <span className="count-badge" aria-label={t('cart.badge', { n: formatNumber(badges.cart) })}>{formatNumber(badges.cart)}</span>}</Link>}
          {canChat && <Link to={user.role === 'farmer' ? '/farmer/orders' : '/orders'}>{t('nav.orders')}{badges.unread > 0 && <span className="count-badge" aria-label={t('orders.badge', { n: formatNumber(badges.unread) })}>{formatNumber(badges.unread)}</span>}</Link>}
          {user?.role === 'farmer' && <Link to="/farmer/payouts">{t('nav.payouts')}</Link>}
          {user?.role === 'operator' && (<>
            <Link to="/staff/deliveries">{t('nav.deliveries')}</Link>
            <Link className="btn btn-small" to="/staff/vehicles">{t('nav.vehicles')}</Link>
          </>)}
          {user?.role === 'admin' && (<>
            <Link to="/admin">{t('nav.dashboard')}</Link>
            <Link to="/admin/applications">{t('nav.applications')}</Link>
            <Link to="/admin/listings">{t('nav.listings')}</Link>
            <Link to="/admin/orders">{t('nav.orders')}</Link>
            <Link to="/staff/deliveries">{t('nav.deliveries')}</Link>
            <Link className="btn btn-small" to="/staff/vehicles">{t('nav.vehicles')}</Link>
            <Link to="/admin/payments">{t('nav.payments')}</Link>
            <Link to="/admin/payouts">{t('nav.payouts')}</Link>
            <Link to="/admin/reports">{t('nav.reports')}</Link>
            <Link to="/admin/prices">{t('nav.prices')}</Link>
            <Link to="/admin/crops">{t('nav.crops')}</Link>
            <Link to="/admin/users">{t('nav.users')}</Link>
          </>)}
          {user && <Link to="/profile">{t('nav.profile')}</Link>}
        </nav>
        <div className="nav-tools">
          <button className="btn btn-small" onClick={switchLanguage}>{i18n.language === 'bn' ? 'English' : 'বাংলা'}</button>
          {user ? <button className="btn btn-small" onClick={onLogout}>{t('nav.logout')}</button> : <Link className="btn btn-small btn-gold" to="/login">{t('nav.login')}</Link>}
        </div>
      </header>
      <main className="container">{children}</main>
      <footer className="footer">
        <div className="footer-in">
          <span><strong>HarvestX</strong>{t('footer.tagline')}</span>
          <nav>
            {(!user || ['general_user', 'farmer', 'buyer'].includes(user.role)) && <Link to="/search">{t('nav.search')}</Link>}
            {user ? <Link to="/profile">{t('nav.profile')}</Link> : <Link to="/login">{t('nav.login')}</Link>}
          </nav>
        </div>
      </footer>
    </div>
  );
}
