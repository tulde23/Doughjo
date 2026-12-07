import { useEffect, useMemo, useRef, useState } from "react";
import type { Quote, Watchlist } from "../types";
import { openSymbol } from "../links";
import { loadUi, saveUi } from "../persist";
import { Th } from "./TableUI";

interface Props {
  watchlists: Watchlist[];
  /** Live quotes by upper-cased symbol (from the toolbar's “$” / live poll). */
  quotes: Record<string, Quote>;
  /** Symbols the account has traded, for the "held / traded" marker. */
  ownedSymbols: Set<string>;
  onCreate: (name: string) => void;
  onDelete: (name: string) => void;
  onAddSymbol: (name: string, symbol: string) => void;
  onRemoveSymbol: (name: string, symbol: string) => void;
  /** Fetch quotes for the given symbols now. `silent` suppresses the success toast. */
  onQuote: (symbols: string[], silent?: boolean) => void;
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
function fmtDate(ms: number): string {
  return new Date(ms).toLocaleDateString([], { year: "numeric", month: "short", day: "2-digit" });
}

/**
 * Watchlists tab. The lists are this app's own — E*TRADE's API has no watchlist
 * resource, so they're kept in the local DB — and are priced with the same quote
 * endpoint the rest of the app uses. Add symbols you want to follow; hit “Quote”
 * (or the toolbar's live-quote toggle) to price them.
 */
export function WatchlistView({
  watchlists,
  quotes,
  ownedSymbols,
  onCreate,
  onDelete,
  onAddSymbol,
  onRemoveSymbol,
  onQuote,
}: Props) {
  const [active, setActive] = useState<string | null>(null);
  const [symInput, setSymInput] = useState("");
  const [newList, setNewList] = useState("");
  const [creating, setCreating] = useState(false);
  // Deleting a list throws away every symbol on it, so it takes two clicks
  // rather than a native confirm dialog.
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Keep a valid selection as lists are added and removed, preferring whichever
  // list was open last session.
  const names = useMemo(() => watchlists.map((w) => w.name), [watchlists]);
  useEffect(() => {
    if (names.length === 0) setActive(null);
    else if (!active || !names.includes(active)) setActive(loadUi("watchlist", names, names[0]));
  }, [names, active]);
  useEffect(() => {
    if (active) saveUi("watchlist", active);
  }, [active]);
  // Never carry a pending delete over to a different list.
  useEffect(() => setConfirmDelete(false), [active]);

  const list = watchlists.find((w) => w.name === active) ?? null;

  // Opening the tab (or switching lists) prices the list immediately, so the
  // numbers are never stale on arrival. Keyed on the symbols themselves, and the
  // callback is held in a ref, so this fires on entry and on list changes — not
  // on every re-render caused by the quotes it just fetched.
  const quoteRef = useRef(onQuote);
  useEffect(() => {
    quoteRef.current = onQuote;
  }, [onQuote]);
  const symbolsKey = (list?.symbols ?? []).map((s) => s.symbol).join(",");
  useEffect(() => {
    // Silent: an automatic fetch shouldn't toast on every visit, but errors still surface.
    if (symbolsKey) quoteRef.current(symbolsKey.split(","), true);
  }, [symbolsKey]);

  const submitSymbol = () => {
    const sym = symInput.trim().toUpperCase();
    if (!sym || !active) return;
    onAddSymbol(active, sym);
    setSymInput("");
  };

  const submitList = () => {
    const name = newList.trim();
    if (!name) return;
    onCreate(name);
    setActive(name);
    setNewList("");
    setCreating(false);
  };

  const rows = (list?.symbols ?? []).map((e) => ({ ...e, q: quotes[e.symbol.toUpperCase()] }));
  const quoted = rows.filter((r) => r.q && r.q.lastPrice > 0);

  return (
    <div className="watchlist">
      <div className="chart-filter">
        <label htmlFor="wl-pick" className="chart-filter-label">List</label>
        <select
          id="wl-pick"
          className="chart-filter-select"
          value={active ?? ""}
          onChange={(e) => setActive(e.target.value)}
          disabled={names.length === 0}
        >
          {names.length === 0 && <option value="">No lists yet</option>}
          {watchlists.map((w) => (
            <option key={w.name} value={w.name}>
              {w.name} ({w.symbols.length})
            </option>
          ))}
        </select>

        {creating && (
          <input
            className="wl-input"
            autoFocus
            value={newList}
            placeholder="List name…"
            onChange={(e) => setNewList(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitList();
              if (e.key === "Escape") {
                setCreating(false);
                setNewList("");
              }
            }}
          />
        )}

        <span className="chart-filter-spacer" />

        {list && !creating && (
          <input
            className="wl-input"
            value={symInput}
            placeholder="Add symbol…"
            onChange={(e) => setSymInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submitSymbol()}
          />
        )}

        {/* Same grouped glyph bar as the main toolbar's actions. */}
        <div className="icon-toolbar" role="toolbar" aria-label="Watchlist actions">
          {creating ? (
            <>
              <button
                className="btn-icon"
                onClick={submitList}
                disabled={!newList.trim()}
                title="Create — add this watchlist"
              >
                ✓
              </button>
              <button
                className="btn-icon"
                onClick={() => {
                  setCreating(false);
                  setNewList("");
                }}
                title="Cancel — don't create a list"
              >
                ✕
              </button>
            </>
          ) : (
            <>
              <button
                className="btn-icon"
                onClick={submitSymbol}
                disabled={!list || !symInput.trim()}
                title="Add — put the typed symbol on this list"
              >
                ＋
              </button>
              <button
                className="btn-icon"
                onClick={() => list && onQuote(list.symbols.map((s) => s.symbol))}
                disabled={!list || list.symbols.length === 0}
                title="Quotes — fetch live quotes for this list"
              >
                $
              </button>
              <span className="toolbar-divider" />
              <button
                className="btn-icon"
                onClick={() => setCreating(true)}
                title="New — create another watchlist"
              >
                ⊞
              </button>
              {confirmDelete ? (
                <button
                  className="btn-icon btn-icon-danger"
                  onClick={() => {
                    if (list) onDelete(list.name);
                    setConfirmDelete(false);
                  }}
                  title={
                    list
                      ? `Click to confirm — deletes “${list.name}” and its ${list.symbols.length} symbol(s)`
                      : "Click to confirm delete"
                  }
                >
                  ✓
                </button>
              ) : (
                <button
                  className="btn-icon"
                  onClick={() => setConfirmDelete(true)}
                  disabled={!list}
                  title={list ? `Delete — remove the “${list.name}” list` : "Delete this list"}
                >
                  🗑
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {!list ? (
        <div className="empty">
          No watchlists yet. Create one to follow symbols you don't own — these lists are
          stored locally in this app (E*TRADE's API has no watchlist endpoint) and priced
          with live quotes.
        </div>
      ) : list.symbols.length === 0 ? (
        <div className="empty">
          “{list.name}” is empty. Add a symbol above to start following it.
        </div>
      ) : (
        <div className="table-wrap">
          <table className="txn-table pnl-table">
            <thead>
              <tr>
                <Th label="Symbol" tip="Ticker symbol. Click it to open the security on E*TRADE." />
                <Th label="Company" tip="Company name as reported by the quote endpoint. Blank until quotes are fetched." />
                <Th num label="Last" tip="Most recent live quote price. Shows “—” until quotes are fetched with the Quote button or the toolbar's live toggle." />
                <Th num label="Change" tip="Change in dollars versus the previous close, from the live quote." />
                <Th num label="Change %" tip="Percent change versus the previous close, from the live quote." />
                <Th label="Added" tip="When you added this symbol to the list." />
                <Th label="" tip="Remove this symbol from the list." />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const owned = ownedSymbols.has(r.symbol.toUpperCase());
                const change = r.q?.changeClose ?? 0;
                return (
                  <tr key={r.symbol}>
                    <td className="sym">
                      <span
                        className="sym-link"
                        onClick={() => openSymbol(r.symbol)}
                        title={`Open ${r.symbol} on E*TRADE`}
                      >
                        {r.symbol}
                      </span>
                      {owned && (
                        <span
                          className="wl-owned"
                          title="You have traded this symbol in the selected account."
                        >
                          {" "}traded
                        </span>
                      )}
                    </td>
                    <td className="desc">{r.q?.companyName || "—"}</td>
                    <td className="num">{r.q && r.q.lastPrice > 0 ? fmtMoney(r.q.lastPrice) : "—"}</td>
                    <td className={`num ${change < 0 ? "neg" : "pos"}`}>
                      {r.q ? fmtSigned(change) : "—"}
                    </td>
                    <td className={`num ${change < 0 ? "neg" : "pos"}`}>
                      {r.q ? fmtPct(r.q.changeClosePercentage) : "—"}
                    </td>
                    <td>{r.addedMs ? fmtDate(r.addedMs) : "—"}</td>
                    <td className="actions">
                      {/* Single click, unlike the transactions table's two-step
                          delete: removing a watched symbol loses nothing but the
                          row, and re-adding it takes one keystroke. */}
                      <button
                        className="row-btn"
                        onClick={() => onRemoveSymbol(list.name, r.symbol)}
                        title={`Remove ${r.symbol} from “${list.name}”`}
                      >
                        🗑
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {list && list.symbols.length > 0 && (
        <div className="chart-caption">
          {quoted.length} of {list.symbols.length} symbol{list.symbols.length === 1 ? "" : "s"}{" "}
          priced. Watchlists are local to this app — E*TRADE's API has no watchlist resource —
          so they aren't synced with the watchlists on etrade.com. Quotes come from the same
          market-data endpoint the rest of the app uses; the toolbar's live toggle refreshes
          them every 15 seconds.
        </div>
      )}
    </div>
  );
}
