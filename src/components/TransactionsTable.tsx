import { Fragment, useMemo, useState } from "react";
import type { Quote, Transaction } from "../types";
import type { SellRealization } from "../pnl";
import { openSymbol } from "../links";

interface Props {
  /** Rows to show — already text-filtered by `filter`. */
  transactions: Transaction[];
  /** Rows in the date range before the text filter, for the "x of y" count. */
  totalInRange: number;
  /** Free-text filter over symbol, description and type. Owned by this tab. */
  filter: string;
  onFilterChange: (v: string) => void;
  /** Realized P&L per sell, keyed by transactionId. */
  realized: Record<string, SellRealization>;
  /** Live quotes by upper-cased symbol (from the Quotes fetch). */
  quotes: Record<string, Quote>;
  /** Edit a manual/imported entry. */
  onEdit: (txn: Transaction) => void;
  /** Delete a manual/imported entry. */
  onDelete: (txn: Transaction) => void;
}

/** Manual/imported entries (editable/deletable) carry a synthesized "imp:" id. */
function isManualEntry(t: Transaction): boolean {
  return t.transactionId.startsWith("imp:");
}

type SortKey = "dateMs" | "transactionType" | "symbol" | "quantity" | "price" | "amount";

const COLUMNS: Array<{ key: SortKey; label: string; numeric?: boolean }> = [
  { key: "dateMs", label: "Date" },
  { key: "transactionType", label: "Type" },
  { key: "symbol", label: "Symbol" },
  { key: "quantity", label: "Qty", numeric: true },
  { key: "price", label: "Price", numeric: true },
  { key: "amount", label: "Amount", numeric: true },
];

function fmtDate(ms: number): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleDateString([], { year: "numeric", month: "short", day: "2-digit" });
}

function fmtMoney(n: number): string {
  return n.toLocaleString([], { style: "currency", currency: "USD" });
}

function fmtNum(n: number): string {
  return n === 0 ? "—" : n.toLocaleString([], { maximumFractionDigits: 4 });
}

function fmtSigned(n: number): string {
  return `${n >= 0 ? "+" : "−"}${fmtMoney(Math.abs(n))}`;
}

/**
 * Stacked, comparable view of every buy/sell line for one symbol. Each line
 * gets a bar proportional to its dollar amount (green buy / red sell) so the
 * relative size of each action is easy to compare at a glance.
 */
function SymbolLines({
  symbol,
  transactions,
  realized,
}: {
  symbol: string;
  transactions: Transaction[];
  realized: Record<string, SellRealization>;
}) {
  const lines = useMemo(
    () =>
      transactions
        .filter((t) => t.symbol === symbol && (t.side === "buy" || t.side === "sell"))
        .sort((a, b) => a.dateMs - b.dateMs),
    [transactions, symbol],
  );
  if (lines.length === 0) {
    return <div className="muted">No buy/sell lines for {symbol}.</div>;
  }
  const maxAbs = Math.max(...lines.map((l) => Math.abs(l.amount)), 1);
  return (
    <div className="sym-lines">
      <div className="sym-lines-head">
        {symbol} — {lines.length} buy/sell {lines.length === 1 ? "line" : "lines"}
      </div>
      {lines.map((l, i) => {
        const r = l.side === "sell" ? realized[l.transactionId] : undefined;
        const width = (Math.abs(l.amount) / maxAbs) * 100;
        return (
          <div className="sym-line" key={l.transactionId || i}>
            <span className="sym-line-date">{l.dateMs ? fmtDate(l.dateMs) : "—"}</span>
            <span className={`badge badge-${l.side}`}>{l.transactionType || l.side}</span>
            <span className="sym-line-qp">
              {fmtNum(l.quantity)} @ {l.price ? fmtMoney(l.price) : "—"}
            </span>
            <div className="sym-line-track">
              <div className={`sym-line-bar bar-${l.side}`} style={{ width: `${width}%` }} />
            </div>
            <span className={`sym-line-amt ${l.amount < 0 ? "neg" : "pos"}`}>{fmtMoney(l.amount)}</span>
            <span className={`sym-line-rl ${r && r.realizedGain < 0 ? "neg" : "pos"}`}>
              {r ? fmtSigned(r.realizedGain) : ""}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function TransactionsTable({
  transactions,
  totalInRange,
  filter,
  onFilterChange,
  realized,
  quotes,
  onEdit,
  onDelete,
}: Props) {
  const [sortKey, setSortKey] = useState<SortKey>("dateMs");
  const [asc, setAsc] = useState(false);
  // Two-click delete confirm: first click arms, second confirms.
  const [confirmId, setConfirmId] = useState<string | null>(null);
  // Row whose symbol's stacked buy/sell lines are expanded below it.
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const sorted = useMemo(() => {
    const rows = [...transactions];
    rows.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      let cmp: number;
      if (typeof av === "number" && typeof bv === "number") cmp = av - bv;
      else cmp = String(av).localeCompare(String(bv));
      return asc ? cmp : -cmp;
    });
    return rows;
  }, [transactions, sortKey, asc]);

  const totalAmount = useMemo(
    () => transactions.reduce((acc, t) => acc + t.amount, 0),
    [transactions],
  );
  const totalRealized = useMemo(
    () =>
      transactions.reduce((acc, t) => {
        const r = t.side === "sell" ? realized[t.transactionId] : undefined;
        return acc + (r ? r.realizedGain : 0);
      }, 0),
    [transactions, realized],
  );

  function toggleSort(key: SortKey) {
    if (key === sortKey) setAsc(!asc);
    else {
      setSortKey(key);
      setAsc(key === "transactionType" || key === "symbol");
    }
  }

  // The filter bar renders above the empty state, never instead of it — filtering
  // down to no matches must still leave the box there to clear.
  const filterBar = (
    <div className="chart-filter">
      <label htmlFor="txn-filter" className="chart-filter-label">
        Filter
      </label>
      <input
        id="txn-filter"
        className="toolbar-filter"
        type="text"
        value={filter}
        placeholder="Symbol, type or description…"
        onChange={(e) => onFilterChange(e.target.value)}
      />
      {filter && (
        <button className="btn-icon" onClick={() => onFilterChange("")} title="Clear the filter">
          ✕
        </button>
      )}
      <span className="chart-filter-count">
        {filter
          ? `${transactions.length} of ${totalInRange} row${totalInRange === 1 ? "" : "s"}`
          : `${totalInRange} row${totalInRange === 1 ? "" : "s"}`}
      </span>
    </div>
  );

  if (transactions.length === 0) {
    return (
      <div className="txn-view">
        {filterBar}
        <div className="empty">
          {filter
            ? `No transactions match “${filter}”.`
            : "No transactions for this account and date range."}
        </div>
      </div>
    );
  }

  return (
    <div className="txn-view">
      {filterBar}
      <div className="table-wrap">
        <table className="txn-table">
          <thead>
            <tr>
              {COLUMNS.map((c) => (
                <th
                  key={c.key}
                  className={`${c.numeric ? "num" : ""} ${sortKey === c.key ? "sorted" : ""}`}
                  onClick={() => toggleSort(c.key)}
                >
                  {c.label}
                  {sortKey === c.key && <span className="sort-arrow">{asc ? " ▲" : " ▼"}</span>}
                </th>
              ))}
              <th className="num">Last</th>
              <th className="num">Realized G/L</th>
              <th>Description</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((t, i) => {
              const rowId = t.transactionId || String(i);
              const expanded = expandedId === rowId;
              return (
                <Fragment key={rowId}>
                  <tr
                    className={`side-${t.side} row-clickable ${expanded ? "row-expanded" : ""}`}
                    onClick={() => setExpandedId(expanded ? null : rowId)}
                    title="Click to compare this symbol's buy/sell lines"
                  >
                    <td>
                      <span className="row-caret">{expanded ? "▾" : "▸"}</span> {fmtDate(t.dateMs)}
                    </td>
                    <td>
                      <span className={`badge badge-${t.side}`}>{t.transactionType || "—"}</span>
                    </td>
                    <td className="sym">
                      {t.symbol ? (
                        <span
                          className="sym-link"
                          onClick={(e) => {
                            e.stopPropagation();
                            openSymbol(t.symbol);
                          }}
                          title={`Open ${t.symbol} on E*TRADE`}
                        >
                          {t.symbol}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="num">{fmtNum(t.quantity)}</td>
                    <td className="num">{t.price === 0 ? "—" : fmtMoney(t.price)}</td>
                    <td className={`num ${t.amount < 0 ? "neg" : "pos"}`}>{fmtMoney(t.amount)}</td>
                    <td className="num">
                      {(() => {
                        const q = quotes[t.symbol.toUpperCase()];
                        return q && q.lastPrice ? fmtMoney(q.lastPrice) : <span className="muted">—</span>;
                      })()}
                    </td>
                    <td className="num">
                      {(() => {
                        const r = realized[t.transactionId];
                        if (t.side !== "sell" || !r) return <span className="muted">—</span>;
                        return (
                          <span className={r.realizedGain < 0 ? "neg" : "pos"}>
                            {fmtSigned(r.realizedGain)}
                            {!r.complete && (
                              <span
                                className="pnl-flag"
                                title="Cost basis incomplete — matching buy(s) fall outside this date range."
                              >
                                {" "}*
                              </span>
                            )}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="desc" title={t.description}>{t.description}</td>
                    <td className="actions" onClick={(e) => e.stopPropagation()}>
                      {isManualEntry(t) && (
                        <>
                          <button
                            className="row-btn"
                            title="Edit this manual entry"
                            onClick={() => {
                              setConfirmId(null);
                              onEdit(t);
                            }}
                          >
                            ✎
                          </button>
                          {confirmId === t.transactionId ? (
                            <button
                              className="row-btn row-btn-danger"
                              title="Click to confirm delete"
                              onClick={() => {
                                setConfirmId(null);
                                onDelete(t);
                              }}
                            >
                              Confirm
                            </button>
                          ) : (
                            <button
                              className="row-btn"
                              title="Delete this manual entry"
                              onClick={() => setConfirmId(t.transactionId)}
                            >
                              🗑
                            </button>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                  {expanded && (
                    <tr className="detail-row">
                      <td colSpan={10}>
                        <SymbolLines symbol={t.symbol} transactions={transactions} realized={realized} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="txn-foot">
              <td>Total</td>
              <td></td>
              <td></td>
              <td className="num"></td>
              <td className="num"></td>
              <td className={`num ${totalAmount < 0 ? "neg" : "pos"}`}>{fmtMoney(totalAmount)}</td>
              <td className="num"></td>
              <td className={`num ${totalRealized < 0 ? "neg" : "pos"}`}>{fmtSigned(totalRealized)}</td>
              <td></td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
