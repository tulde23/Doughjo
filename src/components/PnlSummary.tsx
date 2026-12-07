import type { PnlResult } from "../pnl";
import type { Quote } from "../types";
import { openSymbol } from "../links";
import { Stat, Th } from "./TableUI";

interface Props {
  pnl: PnlResult;
  /** Live quotes by upper-cased symbol (from the Quotes fetch). */
  quotes: Record<string, Quote>;
}

function fmtMoney(n: number): string {
  return n.toLocaleString([], { style: "currency", currency: "USD" });
}
function fmtSigned(n: number): string {
  return `${n >= 0 ? "+" : "−"}${fmtMoney(Math.abs(n))}`;
}
function fmtNum(n: number): string {
  return n.toLocaleString([], { maximumFractionDigits: 4 });
}

/**
 * Per-asset realized P&L (FIFO) plus open position. Sorted by realized gain.
 * Only symbols that had at least one buy or sell appear.
 */
export function PnlSummary({ pnl, quotes }: Props) {
  const rows = pnl.bySymbol.filter((s) => s.sells > 0 || s.sharesHeld > 0);
  if (rows.length === 0) return null;

  const withU = rows.filter((s) => s.unrealizedGain !== undefined);
  const totalUnrealized = withU.reduce((acc, s) => acc + (s.unrealizedGain ?? 0), 0);
  const totalMarketValue = withU.reduce((acc, s) => acc + (s.marketValue ?? 0), 0);
  const totalCostBasis = rows.reduce((acc, s) => acc + (s.sharesHeld > 0 ? s.openCostBasis : 0), 0);

  return (
    <div className="pnl">
      <div className="stat-bar">
        <Stat label="Realized G/L" value={fmtSigned(pnl.totalRealized)} sign={pnl.totalRealized} primary />
        {withU.length > 0 && (
          <Stat label="Unrealized G/L" value={fmtSigned(totalUnrealized)} sign={totalUnrealized} />
        )}
        <Stat label="Cost basis (open)" value={fmtMoney(totalCostBasis)} sign={totalCostBasis} />
        {withU.length > 0 && (
          <Stat label="Market value" value={fmtMoney(totalMarketValue)} sign={totalMarketValue} />
        )}
      </div>
      <div className="table-wrap">
        <table className="txn-table pnl-table">
          <thead>
            <tr>
              <Th label="Symbol" tip="Ticker symbol. Click it to open the security on E*TRADE." />
              <Th num label="Last" tip="Most recent live quote price (fetched via the Quotes button). Shows “—” until quotes are loaded." />
              <Th num label="Sells" tip="Number of sell transactions for this symbol in the selected date range." />
              <Th
                num
                label="Realized G/L"
                tip="Realized gain or loss from shares actually sold, using FIFO cost basis. A “*” flags sells whose matching buys fall outside the date range, so the basis is incomplete."
              />
              <Th num label="Shares held" tip="Open shares still held after FIFO-matching buys against sells in range." />
              <Th num label="Avg cost" tip="Average cost per share of the shares still held (the open lots)." />
              <Th num label="Cost basis (open)" tip="Total cost of the shares still held — average cost × shares held." />
              <Th
                num
                label="Unrealized G/L"
                tip="Paper gain or loss on shares still held, valued at the live quote. Requires a fetched quote, otherwise “—”."
              />
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.symbol}>
                <td className="sym">
                  <span
                    className="sym-link"
                    onClick={() => openSymbol(s.symbol)}
                    title={`Open ${s.symbol} on E*TRADE`}
                  >
                    {s.symbol}
                  </span>
                </td>
                <td className="num">
                  {(() => {
                    const q = quotes[s.symbol.toUpperCase()];
                    return q && q.lastPrice ? fmtMoney(q.lastPrice) : "—";
                  })()}
                </td>
                <td className="num">{s.sells || "—"}</td>
                <td className={`num ${s.realizedGain < 0 ? "neg" : "pos"}`}>
                  {s.sells > 0 ? fmtSigned(s.realizedGain) : "—"}
                  {!s.realizedComplete && (
                    <span className="pnl-flag" title="Some sold shares had no matching buy in this date range — cost basis is incomplete. Widen the range for accurate figures.">
                      {" "}*
                    </span>
                  )}
                </td>
                <td className="num">{s.sharesHeld > 0 ? fmtNum(s.sharesHeld) : "—"}</td>
                <td className="num">{s.sharesHeld > 0 ? fmtMoney(s.avgOpenCost) : "—"}</td>
                <td className="num">{s.sharesHeld > 0 ? fmtMoney(s.openCostBasis) : "—"}</td>
                <td className={`num ${s.unrealizedGain !== undefined && s.unrealizedGain < 0 ? "neg" : "pos"}`}>
                  {s.unrealizedGain !== undefined ? fmtSigned(s.unrealizedGain) : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pnl.anyIncomplete && (
        <div className="pnl-note">
          * Cost basis incomplete — one or more sells had no matching buy inside the
          selected date range. Widen the range so the original purchases are included.
          Unrealized G/L appears once you fetch a live quote in the Chart view.
        </div>
      )}
    </div>
  );
}
