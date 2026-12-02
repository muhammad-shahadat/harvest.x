import { useEffect } from 'react';
import { Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from './AuthContext';
import { supabase } from './supabase';
import Layout from './components/Layout';
import Login from './pages/Login';
import ResetPassword from './pages/ResetPassword';
import Home from './pages/Home';
import Profile from './pages/Profile';
import ApplyFarmer from './pages/ApplyFarmer';
import ApplyBuyer from './pages/ApplyBuyer';
import AdminLogin from './pages/AdminLogin';
import AdminHome from './pages/AdminHome';
import AdminApplications from './pages/AdminApplications';
import AdminApplicationDetail from './pages/AdminApplicationDetail';
import AdminUsers from './pages/AdminUsers';
import DistrictPage from './pages/DistrictPage';
import UpazilaPage from './pages/UpazilaPage';
import Search from './pages/Search';
import ListingDetail from './pages/ListingDetail';
import FarmerListings from './pages/FarmerListings';
import ListingForm from './pages/ListingForm';
import AdminListings from './pages/AdminListings';
import AdminListingDetail from './pages/AdminListingDetail';
import AdminPrices from './pages/AdminPrices';
import AdminCrops from './pages/AdminCrops';
import Messages from './pages/Messages';
import Chat from './pages/Chat';
import AdminReports from './pages/AdminReports';
import Cart from './pages/Cart';
import MyOrders from './pages/MyOrders';
import OrderDetail from './pages/OrderDetail';
import FarmerOrders from './pages/FarmerOrders';
import AdminOrders from './pages/AdminOrders';
import PayOrder from './pages/PayOrder';
import Receipt from './pages/Receipt';
import AdminPayments from './pages/AdminPayments';
import AdminPaymentDetail from './pages/AdminPaymentDetail';
import AdminOrderDetail from './pages/AdminOrderDetail';
import StaffDeliveries from './pages/StaffDeliveries';
import StaffOrder from './pages/StaffOrder';
import StaffVehicles from './pages/StaffVehicles';
import FarmerPayouts from './pages/FarmerPayouts';
import AdminPayouts from './pages/AdminPayouts';
import AdminPayoutDetail from './pages/AdminPayoutDetail';
import AdminIncome from './pages/AdminIncome';
import AdminDelivery from './pages/AdminDelivery';

// Only logged-in users (optionally only certain roles) can open the page inside.
function Protected({ roles, children }) {
  const { user, loading } = useAuth();
  const { t } = useTranslation();
  const { pathname } = useLocation();
  if (loading) return <p className="center muted">{t('common.loading')}</p>;
  // admin pages have their own sign-in page
  // remember where the visitor wanted to go, so Login can send them back after sign in
  if (!user) return <Navigate to={pathname.startsWith('/admin') ? '/admin/login' : '/login'} state={{ from: pathname }} replace />;
  if (roles && !roles.includes(user.role)) return <Navigate to="/" replace />;
  return children;
}

// The "reset password" e-mail link signs the person in and lands on the home page (the e-mail link cannot carry a deep path
// through GitHub Pages). When AuthContext sees that, send them to the form where they choose the new password.
function RecoveryGate() {
  const { recovery } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useEffect(() => { if (recovery && pathname !== '/reset-password') navigate('/reset-password', { replace: true }); }, [recovery, pathname, navigate]);
  return null;
}

// A new account that said at sign-up "I want to sell / buy" lands on the matching application form once (then the wish is cleared).
// Only on the home page, so it never hijacks a page the person opened on purpose.
function IntentGate() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useEffect(() => {
    if (!user || user.role !== 'general_user' || pathname !== '/') return;
    supabase.auth.getSession().then(({ data }) => {
      const intent = data.session?.user?.user_metadata?.intent;
      if (!['farmer', 'buyer'].includes(intent)) return;
      supabase.auth.updateUser({ data: { intent: null } }).catch(() => {});
      if (!user.applications?.[intent]) navigate(`/apply/${intent}`, { replace: true });   // already applied: nothing to do
    });
  }, [user?.id, user?.role, pathname]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

export default function App() {
  return (
    <Layout>
      <RecoveryGate />
      <IntentGate />
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/reset-password" element={<ResetPassword />} />
        <Route path="/" element={<Home />} />
        <Route path="/profile" element={<Protected><Profile /></Protected>} />
        <Route path="/apply/farmer" element={<Protected roles={['general_user']}><ApplyFarmer /></Protected>} />
        <Route path="/apply/buyer" element={<Protected roles={['general_user']}><ApplyBuyer /></Protected>} />
        <Route path="/district/:id" element={<DistrictPage />} />
        <Route path="/upazila/:id" element={<UpazilaPage />} />
        <Route path="/search" element={<Search />} />
        <Route path="/listings/:id" element={<ListingDetail />} />
        <Route path="/messages" element={<Protected roles={['farmer', 'buyer']}><Messages /></Protected>} />
        <Route path="/messages/:id" element={<Protected roles={['farmer', 'buyer']}><Chat /></Protected>} />
        <Route path="/cart" element={<Protected roles={['buyer']}><Cart /></Protected>} />
        <Route path="/orders" element={<Protected roles={['buyer']}><MyOrders /></Protected>} />
        <Route path="/orders/:id" element={<Protected roles={['buyer']}><OrderDetail /></Protected>} />
        <Route path="/orders/:id/pay" element={<Protected roles={['buyer']}><PayOrder /></Protected>} />
        <Route path="/orders/:id/receipt" element={<Protected roles={['buyer']}><Receipt /></Protected>} />
        <Route path="/farmer/orders" element={<Protected roles={['farmer']}><FarmerOrders /></Protected>} />
        <Route path="/farmer/orders/:id" element={<Protected roles={['farmer']}><OrderDetail /></Protected>} />
        <Route path="/farmer/payouts" element={<Protected roles={['farmer']}><FarmerPayouts /></Protected>} />
        <Route path="/farmer/listings" element={<Protected roles={['farmer']}><FarmerListings /></Protected>} />
        <Route path="/farmer/listings/new" element={<Protected roles={['farmer']}><ListingForm /></Protected>} />
        <Route path="/farmer/listings/:id/edit" element={<Protected roles={['farmer']}><ListingForm /></Protected>} />
        <Route path="/admin/login" element={<AdminLogin />} />
        <Route path="/admin" element={<Protected roles={['admin']}><AdminHome /></Protected>} />
        <Route path="/admin/applications" element={<Protected roles={['admin']}><AdminApplications /></Protected>} />
        <Route path="/admin/applications/:kind/:userId" element={<Protected roles={['admin']}><AdminApplicationDetail /></Protected>} />
        <Route path="/admin/users" element={<Protected roles={['admin']}><AdminUsers /></Protected>} />
        <Route path="/admin/listings" element={<Protected roles={['admin']}><AdminListings /></Protected>} />
        <Route path="/admin/listings/:id" element={<Protected roles={['admin']}><AdminListingDetail /></Protected>} />
        <Route path="/admin/orders" element={<Protected roles={['admin']}><AdminOrders /></Protected>} />
        <Route path="/admin/orders/:id" element={<Protected roles={['admin']}><AdminOrderDetail /></Protected>} />
        <Route path="/admin/payments" element={<Protected roles={['admin']}><AdminPayments /></Protected>} />
        <Route path="/admin/payments/:id" element={<Protected roles={['admin']}><AdminPaymentDetail /></Protected>} />
        <Route path="/admin/reports" element={<Protected roles={['admin']}><AdminReports /></Protected>} />
        <Route path="/admin/prices" element={<Protected roles={['admin']}><AdminPrices /></Protected>} />
        <Route path="/admin/crops" element={<Protected roles={['admin']}><AdminCrops /></Protected>} />
        <Route path="/admin/payouts" element={<Protected roles={['admin']}><AdminPayouts /></Protected>} />
        <Route path="/admin/payouts/:id" element={<Protected roles={['admin']}><AdminPayoutDetail /></Protected>} />
        <Route path="/admin/income" element={<Protected roles={['admin']}><AdminIncome /></Protected>} />
        <Route path="/admin/delivery" element={<Protected roles={['admin']}><AdminDelivery /></Protected>} />
        <Route path="/staff/deliveries" element={<Protected roles={['admin', 'operator']}><StaffDeliveries /></Protected>} />
        <Route path="/staff/orders/:id" element={<Protected roles={['admin', 'operator']}><StaffOrder /></Protected>} />
        <Route path="/staff/vehicles" element={<Protected roles={['admin', 'operator']}><StaffVehicles /></Protected>} />
        <Route path="/operator" element={<Navigate to="/staff/deliveries" replace />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Layout>
  );
}
