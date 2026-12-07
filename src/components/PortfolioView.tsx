import type { AccountBalance, Position } from "../types";
import { openSymbol } from "../links";
import { Stat, Th } from "./TableUI";

interface Props {
  positions: Position[];
  /** Account cash + total value from the Balance API (null until loaded). */
  balance: AccountBalance | null;
}

function fmtMoney(n: number): string {
  return n.toLocaleString([], { style: "currency", currency: "USD" });
}
function fmtSigned(n: number): string {
  return `${n >= 0 ? "+" : "−"}${fmtMoney(Math.abs(n))}`;
}
function fmtPct(n: number): string {
  return `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(2)}%`;
}
function fmtNum(n: number): string {
  return n.toLocaleString([], { maximumFractionDigits: 4 });
}

/** Holding age from acquisition date to now, e.g. "12d", "5mo", "3y 2mo". */
function fmtAge(acquiredMs: number): string {
  if (!acquiredMs) return "—";
  const days = Math.max(0, Math.floor((Date.now() - acquiredMs) / 86_400_000));
  if (days < 31) return `${days}d`;
  const months = Math.floor(days / 30.4375);
  if (months < 12) return `${months}mo`;
  const years = Math.floor(months / 12);
  const remMonths = months % 12;
  return remMonths ? `${years}y ${remMonths}mo` : `${years}y`;
}

/**
 * Current holdings for the selected account, from E*TRADE's View Portfolio API
 * (live). Distinct from the FIFO P&L tab, which is derived from cached
 * transactions — this reflects E*TRADE's own position/market data.
 */
export function PortfolioView({ positions, balance }: Props) {
  if (positions.length === 0) {
    return (
      <div className="empty">
        No holdings returned for this account. (E*TRADE reports an empty portfolio, or the
        position data isn't available right now.)
      </div>
    );
  }

  const totalValue = positions.reduce((a, p) => a + p.marketValue, 0);
  const totalGain = positions.reduce((a, p) => a + p.totalGain, 0);
  const totalDays = positions.reduce((a, p) => a + p.daysGain, 0);
  const cash = balance?.cash ?? 0;
  const totalAssets = totalValue + cash;

  return (
    <div className="pnl">
      <div className="stat-bar">
        <Stat label="Market value" value={fmtMoney(totalValue)} sign={totalValue} />
        {balance && <Stat label="Cash" value={fmtMoney(cash)} sign={cash} />}
        {balance && <Stat label="Total assets" value={fmtMoney(totalAssets)} sign={totalAssets} primary />}
        <Stat label="Total G/L" value={fmtSigned(totalGain)} sign={totalGain} />
        <Stat label="Day's G/L" value={fmtSigned(totalDays)} sign={totalDays} />
      </div>
      <div className="table-wrap">
        <table className="txn-table pnl-table">
          <thead>
            <tr>
              <Th label="Symbol" tip="Ticker symbol of the holding. Click it to open the security on E*TRADE." />
              <Th label="Description" tip="Full security name as reported by E*TRADE." />
              <Th num label="Qty" tip="Number of shares (or units) currently held." />
              <Th num label="Price paid" tip="Your average cost per share for this position." />
              <Th
                num
                label="Age"
                tip="How long you've held this position, from E*TRADE's acquisition date to today. Averaged multi-lot positions may not report a date and show “—”."
              />
              <Th num label="Last" tip="Most recent trade price for the security." />
              <Th num label="Market value" tip="Current value of the position — quantity × last price." />
              <Th
                num
                label="Total G/L"
                tip="Unrealized gain or loss in dollars since you acquired the position (market value − cost basis)."
              />
              <Th
                num
                label="Return"
                tip="Total return on investment as a percentage — total gain ÷ cost basis."
              />
              <Th
                num
                label="Day's G/L"
                tip="Change in the position's value during today's session, in dollars and percent."
              />
              <Th
                num
                label="% Port."
                tip="This position's market value as a share of your total holdings. Based on holdings only — it excludes cash."
              />
            </tr>
          </thead>
          <tbody>
            {positions.map((p) => (
              <tr key={p.symbol}>
                <td className="sym">
                  <span
                    className="sym-link"
                    onClick={() => openSymbol(p.symbol)}
                    title={`Open ${p.symbol} on E*TRADE`}
                  >
                    {p.symbol}
                  </span>
                </td>
                <td className="desc" title={p.description}>{p.description}</td>
                <td className="num">{fmtNum(p.quantity)}</td>
                <td className="num">{p.pricePaid ? fmtMoney(p.pricePaid) : "—"}</td>
                <td className="num" title={p.dateAcquiredMs ? new Date(p.dateAcquiredMs).toLocaleDateString() : undefined}>
                  {fmtAge(p.dateAcquiredMs)}
                </td>
                <td className="num">{p.lastTrade ? fmtMoney(p.lastTrade) : "—"}</td>
                <td className="num">{fmtMoney(p.marketValue)}</td>
                <td className={`num ${p.totalGain < 0 ? "neg" : "pos"}`}>{fmtSigned(p.totalGain)}</td>
                <td className={`num ${p.totalGain < 0 ? "neg" : "pos"}`}>{fmtPct(p.totalGainPct)}</td>
                <td className={`num ${p.daysGain < 0 ? "neg" : "pos"}`}>
                  {fmtSigned(p.daysGain)} <span className="muted">({fmtPct(p.daysGainPct)})</span>
                </td>
                <td className="num">{p.pctOfPortfolio ? `${p.pctOfPortfolio.toFixed(1)}%` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
