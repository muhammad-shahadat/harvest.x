import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage } from '../i18n';
import { formatBdt } from '../format';

// Module 9: where the money is. Always: collected - refunded = owed to farmers + HarvestX income.
export default function AdminIncome() {
  const { t } = useTranslation();
  const [i, setI] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { api('/api/admin/income').then((d) => setI(d.income)).catch((e) => setError(errorMessage(e))); }, []);
  if (!i) return error ? <p className="error">{error}</p> : <p className="loading">{t('common.loading')}</p>;

  const Row = ({ k, v, strong, minus }) => <tr className={strong ? 'pay-total' : ''}><th>{t(`income.${k}`)}</th><td>{minus ? '− ' : ''}{formatBdt(v)}</td></tr>;
  return (
    <div>
      <Link className="back" to="/admin/payouts">← {t('payout.adminTitle')}</Link>
      <div className="page-head"><h1>{t('income.title')}</h1></div>
      <p className="muted">{t('income.intro')}</p>
      <div className="stat-grid pay-totals">
        <div className="stat"><strong>{formatBdt(i.totalIncomePoisha)}</strong><span>{t('income.totalIncome')}</span></div>
        <div className="stat"><strong>{formatBdt(i.deliveryProfitPoisha)}</strong><span>{t('income.deliveryProfit')}</span></div>
        <div className="stat"><strong>{formatBdt(i.stillToPayPoisha)}</strong><span>{t('income.stillToPay')}</span></div>
      </div>
      <div className="card">
        <h3>{t('income.moneyIn')}</h3>
        <table className="pay-lines"><tbody>
          <Row k="collected" v={i.collectedPoisha} />
          <Row k="refunded" v={i.refundedPoisha} minus />
          <Row k="kept" v={i.collectedPoisha - i.refundedPoisha} strong />
        </tbody></table>
      </div>
      <div className="card">
        <h3>{t('income.split')}</h3>
        <table className="pay-lines"><tbody>
          <Row k="commission" v={i.commissionPoisha} />
          <Row k="deduction" v={i.deductionPoisha} />
          <Row k="deliveryIncome" v={i.deliveryIncomePoisha} />
          <Row k="totalIncome" v={i.totalIncomePoisha} strong />
          <Row k="owed" v={i.owedToFarmersPoisha} strong />
        </tbody></table>
        <p className="muted small">{t('income.identity')}</p>
      </div>
      <div className="card">
        <h3>{t('income.farmers')}</h3>
        <table className="pay-lines"><tbody>
          <Row k="owed" v={i.owedToFarmersPoisha} />
          <Row k="paidOut" v={i.paidToFarmersPoisha} minus />
          <Row k="stillToPay" v={i.stillToPayPoisha} strong />
        </tbody></table>
        <div className="my-actions"><Link className="btn btn-small" to="/admin/payouts">{t('payout.adminTitle')}</Link></div>
      </div>
      <div className="card">
        <h3>{t('income.deliveryTitle')}</h3>
        <table className="pay-lines"><tbody>
          <Row k="deliveryIncome" v={i.deliveryIncomePoisha} />
          <Row k="transportCost" v={i.transportCostPoisha} minus />
          <Row k="deliveryProfit" v={i.deliveryProfitPoisha} strong />
        </tbody></table>
        <p className="muted small">{t('income.costNote')}</p>
      </div>
    </div>
  );
}
