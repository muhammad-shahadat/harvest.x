import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { errorMessage } from '../i18n';
import { dateOnly, formatBdt, formatNumber, pick } from '../format';

const ROWS = 7;          // rows shown when nobody is searching
const MAX_FOUND = 30;    // most rows shown for one search

// FR-33 / FR-34 on the home page: today's retail market rates, shown like a bazaar price board.
// The server sends the current prices and, for 2 more days after a price expires, the old price (stale = true).
// After that nothing is sent and the board says "No recent price information".
// The search box filters ALL the prices the server sent by crop name (Bangla or English), so a visitor can find any crop.
export default function PriceBoard() {
  const { t } = useTranslation();
  const [prices, setPrices] = useState(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');

  useEffect(() => {
    api('/api/retail-prices').then((d) => setPrices(d.prices)).catch((e) => setError(errorMessage(e)));
  }, []);

  const query = q.trim().toLowerCase();
  const rows = useMemo(() => {
    const all = prices || [];
    if (!query) return all.slice(0, ROWS);
    return all.filter((p) => `${p.cropNameBn} ${p.cropNameEn}`.toLowerCase().includes(query)).slice(0, MAX_FOUND);
  }, [prices, query]);

  return (
    <section className="board" aria-label={t('prices.todayTitle')}>
      <h2>{t('prices.todayTitle')}</h2>
      {prices && prices.length > 0 && (
        <div className="board-search">
          <input type="text" inputMode="search" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} maxLength={40}
            placeholder={t('prices.searchHint')} aria-label={t('prices.search')} />
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {prices === null && !error && <p>{t('common.loading')}</p>}
      {prices && prices.length === 0 && <p className="notice">{t('prices.none')}</p>}
      {prices && prices.length > 0 && rows.length === 0 && <p className="notice">{t('prices.noMatch', { q: q.trim() })}</p>}
      {rows.length > 0 && (
        <div className="board-scroll">
          <table>
            <thead><tr><th>{t('prices.crop')}</th><th>{t('prices.price')}</th></tr></thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td>{pick(p, 'cropName')}<span className="where">{pick(p, 'marketName')} · {dateOnly(p.observedOn)}</span>
                    {p.stale && <span className="old-price">{t('prices.old', { n: formatNumber(p.daysOld) })}</span>}</td>
                  <td><span className={`rate ${p.stale ? 'rate-old' : ''}`}>{formatBdt(p.pricePoisha)}</span> <span className="unit">/ {t(`units.${p.unit}Short`)}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {prices && !query && prices.length > ROWS && <p className="foot">{t('prices.moreHint', { n: formatNumber(ROWS), total: formatNumber(prices.length) })}</p>}
      <p className="foot">{t('prices.note')}</p>
    </section>
  );
}
