import { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../AuthContext';
import { StatusBadge } from '../components/ApplicationStatus';
import DistrictGrid from '../components/DistrictGrid';
import PriceBoard from '../components/PriceBoard';
import ListingCard from '../components/ListingCard';
import { api } from '../api';
import { pick } from '../format';

export default function Home() {
  const { t } = useTranslation();
  const { user, loading } = useAuth(); // user is null for a visitor who is not logged in: the home page is public
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [fresh, setFresh] = useState([]);
  const [crops, setCrops] = useState([]);
  // newest live listings for the strip under the hero (a failed request just hides the strip)
  useEffect(() => { api('/api/listings?sort=newest&pageSize=4').then((d) => setFresh(d.items)).catch(() => {}); }, []);
  // crop shortcuts under the search box (a failed request just hides them)
  useEffect(() => { api('/api/crops').then((d) => setCrops(d.crops.slice(0, 8))).catch(() => {}); }, []);
  if (loading) return <p className="loading">{t('common.loading')}</p>;
  if (user?.role === 'admin') return <Navigate to="/admin" replace />;
  if (user?.role === 'operator') return <Navigate to="/operator" replace />;

  const { farmer, buyer } = user?.applications || {};

  return (
    <div>
      <div className="hero">
        <section>
          {user && <p className="hello">{t('home.welcome', { name: user.fullName })} <span className="badge">{t(`role.${user.role}`)}</span>{user.status !== 'active' && <span className="badge badge-rejected">{t(`accountStatus.${user.status}`)}</span>}</p>}
          <h1>{t('home.heroTitle')}</h1>
          {/* FR-5, FR-6: find crops by name */}
          <form className="hero-search" onSubmit={(e) => { e.preventDefault(); navigate(`/search?q=${encodeURIComponent(q.trim())}`); }}>
            <input type="search" placeholder={t('browse.searchPlaceholder')} aria-label={t('browse.search')} value={q} onChange={(e) => setQ(e.target.value)} />
            <button className="btn btn-gold">{t('browse.search')}</button>
          </form>
          <p className="lead">{t('home.lead')}</p>
          {crops.length > 0 && (
            <div className="chips" aria-label={t('home.quickCrops')}>
              {crops.map((c) => <Link key={c.id} className="chip" to={`/search?cropId=${c.id}`}>{pick(c, 'name')}</Link>)}
            </div>
          )}
          {user?.status === 'suspended' && <p className="error">{t('home.suspended')} {user.statusReason}</p>}
          {!user && <div className="row"><Link className="btn btn-primary" to="/login">{t('nav.login')}</Link><span className="muted">{t('home.signInPrompt')}</span></div>}
        </section>
        <PriceBoard />
      </div>

      {user?.role === 'general_user' && (
        <>
          <p>{t('home.generalInfo')}</p>
          <div className="grid pitch-grid">
            <div className="card pitch">
              <h2>🧑‍🌾 {t('home.farmerTitle')}</h2>
              <p className="muted">{t('home.farmerText')}</p>
              {farmer ? <p><StatusBadge status={farmer.status} /></p> : null}
              <Link className="btn btn-primary" to="/apply/farmer">{farmer ? t('home.viewApplication') : t('home.applyFarmer')}</Link>
            </div>
            <div className="card pitch">
              <h2>🏪 {t('home.buyerTitle')}</h2>
              <p className="muted">{t('home.buyerText')}</p>
              {buyer ? <p><StatusBadge status={buyer.status} /></p> : null}
              <Link className="btn btn-primary" to="/apply/buyer">{buyer ? t('home.viewApplication') : t('home.applyBuyer')}</Link>
            </div>
          </div>
        </>
      )}

      {(user?.role === 'farmer' || user?.role === 'buyer') && (
        <section>
          <p className="success">✅ {t('home.approvedTitle')}. {t('home.approvedText')}</p>
          <div className="actions">
            {user.role === 'farmer' && <Link className="action" to="/farmer/listings"><span className="ico">🌾</span>{t('nav.myListings')}</Link>}
            {user.role === 'farmer' && <Link className="action" to="/farmer/listings/new"><span className="ico">➕</span>{t('myListings.new')}</Link>}
            {user.role === 'buyer' && <Link className="action" to="/search"><span className="ico">🔎</span>{t('nav.search')}</Link>}
            {user.role === 'buyer' && <Link className="action" to="/cart"><span className="ico">🛒</span>{t('nav.cart')}</Link>}
            {user.role === 'buyer' && <Link className="action" to="/orders"><span className="ico">📦</span>{t('nav.orders')}</Link>}
            {user.role === 'farmer' && <Link className="action" to="/farmer/orders"><span className="ico">📦</span>{t('nav.orders')}</Link>}
            {['farmer', 'buyer'].includes(user.role) && <Link className="action" to="/messages"><span className="ico">💬</span>{t('nav.messages')}</Link>}
            <Link className="action" to="/profile"><span className="ico">👤</span>{t('nav.profile')}</Link>
          </div>
          <p className="muted">{t('home.comingSoon')}</p>
        </section>
      )}

      {fresh.length > 0 && (
        <>
          <div className="section-head"><h2>{t('home.freshTitle')}</h2><Link to="/search">{t('home.seeAll')}</Link></div>
          <div className="listing-grid">{fresh.map((l) => <ListingCard key={l.id} listing={l} />)}</div>
        </>
      )}
      {/* visitors: what the site is for, for each kind of user (also fills the page under the listings) */}
      {!user && (
        <div className="grid pitch-grid">
          <div className="card pitch">
            <h2>🧑‍🌾 {t('home.farmerTitle')}</h2>
            <p className="muted">{t('home.farmerText')}</p>
            <Link className="btn btn-primary" to="/login">{t('home.signInToApply')}</Link>
          </div>
          <div className="card pitch">
            <h2>🏪 {t('home.buyerTitle')}</h2>
            <p className="muted">{t('home.buyerText')}</p>
            <Link className="btn btn-primary" to="/login">{t('home.signInToApply')}</Link>
          </div>
        </div>
      )}
      <h2>{t('browse.districtsTitle')}</h2>
      <DistrictGrid />

      {user && (
        <div className="card">
          <h3>{t('home.checklist')}</h3>
          <p><Link to="/profile">{t('home.completeProfile')}</Link></p>
        </div>
      )}
    </div>
  );
}
