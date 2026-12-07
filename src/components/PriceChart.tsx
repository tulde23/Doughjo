import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { api } from "../api";
import type { Quote, Transaction } from "../types";
import { cashFor, computePnl } from "../pnl";
import { openSymbol } from "../links";
import { loadUi, saveUi } from "../persist";
import { Th } from "./TableUI";

interface Props {
  transactions: Transaction[];
  /** Pre-fetched live quotes by upper-cased symbol (from the global Quotes fetch). */
  quotes?: Record<string, Quote>;
}

interface Point {
  ms: number;
  price: number;
  qty: number;
  side: "buy" | "sell";
  txn: Transaction;
}

/** Tiles or list; the choice persists across restarts. */
const CHART_MODES = ["tiles", "list"] as const;
type ChartMode = (typeof CHART_MODES)[number];

const W = 460;
const H = 250;
const PAD = { top: 16, right: 16, bottom: 34, left: 60 };

function fmtMoney(n: number): string {
  return n.toLocaleString([], { style: "currency", currency: "USD" });
}
function fmtSigned(n: number): string {
  return `${n >= 0 ? "+" : "−"}${fmtMoney(Math.abs(n))}`;
}
function fmtDate(ms: number): string {
  return new Date(ms).toLocaleDateString([], { year: "numeric", month: "short", day: "2-digit" });
}
function fmtNum(n: number): string {
  return n.toLocaleString([], { maximumFractionDigits: 4 });
}
const DAY_MS = 86_400_000;
/**
 * Compact holding period: "18d", "6mo 1d", "2y 3mo". Months are counted on the
 * calendar, not as a fixed 30.44 days — Jan 26 → Jul 27 should read "6mo 1d",
 * which averaged months would render as the misleading "5mo 30d".
 */
function fmtDuration(startMs: number, endMs: number): string {
  const days = Math.max(0, Math.round((endMs - startMs) / DAY_MS));
  if (days < 62) return `${days}d`;
  const from = new Date(startMs);
  const to = new Date(endMs);
  let months =
    (to.getFullYear() - from.getFullYear()) * 12 + (to.getMonth() - from.getMonth());
  if (to.getDate() < from.getDate()) months--;
  if (months >= 12) {
    const rem = months % 12;
    return rem > 0 ? `${Math.floor(months / 12)}y ${rem}mo` : `${Math.floor(months / 12)}y`;
  }
  // Days left over after the whole months, measured from the same day-of-month.
  const anchor = new Date(startMs);
  anchor.setMonth(anchor.getMonth() + months);
  const rem = Math.max(0, Math.round((endMs - anchor.getTime()) / DAY_MS));
  return rem > 0 ? `${months}mo ${rem}d` : `${months}mo`;
}

/**
 * Place a marker's hover tooltip inside the panel. Offsets are percentages of the
 * viewBox rather than raw viewBox pixels because the SVG scales to the host's
 * width — px offsets drift as the grid column resizes. Near an edge the bubble
 * flips to grow inward, so panels at the right of the grid no longer have their
 * tooltip clipped by the scrolling content area.
 */
function tooltipStyle(x: number, y: number): CSSProperties {
  const flipX = x > W * 0.55;
  const flipY = y < H * 0.35;
  const style: CSSProperties = {
    top: `${(y / H) * 100}%`,
    transform: `translate(${flipX ? "-10px" : "10px"}, ${flipY ? "10px" : "calc(-100% - 10px)"})`,
  };
  if (flipX) style.right = `${((W - x) / W) * 100}%`;
  else style.left = `${(x / W) * 100}%`;
  return style;
}

interface Position {
  symbol: string;
  /** Opening (first buy/trade) date of this round-trip. */
  openMs: number;
  /** True once the running share count returned to zero (fully exited). */
  closed: boolean;
  txns: Transaction[];
}

/**
 * Split one symbol's trades into round-trip positions. Walking in date order, a
 * position opens on the first trade and closes when the running share count
 * returns to ~zero; a subsequent buy starts a fresh position. This is what lets
 * a symbol that was traded several times show up as several panels.
 */
function splitPositions(symbol: string, txns: Transaction[]): Position[] {
  const sorted = [...txns]
    .filter((t) => t.price > 0 && (t.side === "buy" || t.side === "sell"))
    .sort((a, b) => a.dateMs - b.dateMs);
  const out: Position[] = [];
  let cur: Transaction[] = [];
  let running = 0;
  let openMs = 0;
  // A position only counts as round-tripped once it actually held shares (or a
  // sell drove it short — i.e. the opening buy is before the fetched range).
  // Without this, a buy row carrying no quantity leaves running at exactly 0 and
  // would close a bogus one-trade "position" that nothing can be valued against.
  let everLong = false;
  for (const t of sorted) {
    if (cur.length === 0) openMs = t.dateMs;
    cur.push(t);
    running += (t.side === "buy" ? 1 : -1) * Math.abs(t.quantity);
    if (running > 1e-9) everLong = true;
    else if (everLong || running < -1e-9) {
      out.push({ symbol, openMs, closed: true, txns: cur });
      cur = [];
      running = 0;
      everLong = false;
    }
  }
  if (cur.length > 0) out.push({ symbol, openMs, closed: false, txns: cur });
  return out;
}

/** Rollup of one position, shared by the tile and list views. */
interface PositionSummary {
  /** First buy in range; null when the opening buy predates the fetched range. */
  boughtMs: number | null;
  /** Last sell in range; null while the position is still fully held. */
  soldMs: number | null;
  buyCount: number;
  sellCount: number;
  /**
   * How long the money was invested: first buy → last sell, or → today while the
   * position is still open. Null when the opening buy is outside the date range,
   * since the entry date is then unknown.
   */
  heldMs: number | null;
  /** End of the holding period — last sell, or today while still open. */
  exitMs: number;
  sharesBought: number;
  sharesSold: number;
  sharesHeld: number;
  /** Cash per share, fees included. */
  avgBuyPrice: number;
  avgSellPrice: number;
  invested: number;
  proceeds: number;
  realized: number;
  realizedComplete: boolean;
  open: boolean;
  /** False when the opening buy predates the range, so cost basis is unknown. */
  basisKnown: boolean;
  /**
   * Gain or loss that would have been realized had the whole position been kept:
   * today's quote on every share bought, less what was paid. With no buy in range
   * the sale proceeds stand in for the basis — i.e. holding vs. having sold.
   * Null until a live quote is available.
   */
  ifKeptGain: number | null;
  /** Gross worth of those shares at the live quote (hover detail). */
  ifKeptValue: number | null;
}

function summarize(p: Position, quote: Quote | null, nowMs: number): PositionSummary {
  const buys = p.txns.filter((t) => t.side === "buy" && t.price > 0);
  const sells = p.txns.filter((t) => t.side === "sell" && t.price > 0);
  const sharesBought = buys.reduce((a, t) => a + Math.abs(t.quantity), 0);
  const sharesSold = sells.reduce((a, t) => a + Math.abs(t.quantity), 0);
  const invested = buys.reduce((a, t) => a + cashFor(t), 0);
  const proceeds = sells.reduce((a, t) => a + cashFor(t), 0);
  const pnl = computePnl(p.txns).bySymbol.find((s) => s.symbol === p.symbol);
  const sharesHeld = pnl?.sharesHeld ?? 0;
  const open = sharesHeld > 1e-9;
  const price = quote && quote.lastPrice > 0 ? quote.lastPrice : null;
  // Project the whole position forward to today. With no buy in range the sold
  // shares and their proceeds are all we know about.
  const basisKnown = sharesBought > 1e-9;
  const projShares = basisKnown ? sharesBought : sharesSold;
  const projBasis = basisKnown ? invested : proceeds;
  const boughtMs = buys.length ? Math.min(...buys.map((t) => t.dateMs)) : null;
  const soldMs = sells.length ? Math.max(...sells.map((t) => t.dateMs)) : null;
  // Still holding shares → the clock is still running, so measure to today.
  const exitMs = open || soldMs === null ? nowMs : soldMs;
  return {
    boughtMs,
    soldMs,
    heldMs: boughtMs === null ? null : Math.max(0, exitMs - boughtMs),
    exitMs,
    buyCount: buys.length,
    sellCount: sells.length,
    sharesBought,
    sharesSold,
    sharesHeld,
    avgBuyPrice: sharesBought > 1e-9 ? invested / sharesBought : 0,
    avgSellPrice: sharesSold > 1e-9 ? proceeds / sharesSold : 0,
    invested,
    proceeds,
    realized: pnl?.realizedGain ?? 0,
    realizedComplete: pnl?.realizedComplete ?? true,
    open,
    basisKnown,
    ifKeptGain: price === null ? null : projShares * price - projBasis,
    ifKeptValue: price === null ? null : projShares * price,
  };
}

/** A position plus its display label, as rendered by either view. */
interface Row {
  p: Position;
  seqLabel: string | null;
}

/**
 * Chart view, grouped by symbol → position: one compact panel per round-trip.
 * A symbol traded more than once yields multiple panels, ordered by symbol then
 * opening buy date. Each panel draws a price line from that position's executed
 * fill prices (E*TRADE exposes no historical OHLC) with green buy / red sell
 * markers, its realized P&L, and an on-demand live-quote overlay.
 */
export function PriceChart({ transactions, quotes }: Props) {
  const positions = useMemo(() => {
    const bySymbol = new Map<string, Transaction[]>();
    for (const t of transactions) {
      if (!t.symbol) continue;
      const arr = bySymbol.get(t.symbol);
      if (arr) arr.push(t);
      else bySymbol.set(t.symbol, [t]);
    }
    const all: Position[] = [];
    for (const [sym, txns] of bySymbol) all.push(...splitPositions(sym, txns));
    // Group same symbols together; buy (open) date is the tie-breaker.
    all.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.openMs - b.openMs);
    return all;
  }, [transactions]);

  // Distinct symbols present, for the in-view symbol filter.
  const symbols = useMemo(
    () => Array.from(new Set(positions.map((p) => p.symbol))).sort(),
    [positions],
  );
  const [symFilter, setSymFilter] = useState("");
  const [mode, setMode] = useState<ChartMode>(() => loadUi("chartMode", CHART_MODES, "tiles"));
  useEffect(() => saveUi("chartMode", mode), [mode]);
  // Clear the filter if the chosen symbol drops out (e.g. date range changed).
  useEffect(() => {
    if (symFilter && !symbols.includes(symFilter)) setSymFilter("");
  }, [symbols, symFilter]);

  if (positions.length === 0) {
    return (
      <div className="empty">
        No priced buy/sell trades in this range. Adjust the date range or switch to the
        Table view.
      </div>
    );
  }

  const visible = symFilter ? positions.filter((p) => p.symbol === symFilter) : positions;

  // Number repeated positions of the same symbol (#1, #2, …) so rows and panels
  // are distinguishable at a glance. Totals come from the full set so labels stay
  // correct even while filtered to a single symbol.
  const seq = new Map<string, number>();
  const symbolTotal = new Map<string, number>();
  for (const p of positions) symbolTotal.set(p.symbol, (symbolTotal.get(p.symbol) ?? 0) + 1);
  const rows: Row[] = visible.map((p) => {
    const n = (seq.get(p.symbol) ?? 0) + 1;
    seq.set(p.symbol, n);
    return { p, seqLabel: (symbolTotal.get(p.symbol) ?? 1) > 1 ? `#${n}` : null };
  });

  return (
    <div className="chart-grouped">
      <div className="chart-filter">
        <label htmlFor="chart-sym" className="chart-filter-label">Symbol</label>
        <select
          id="chart-sym"
          className="chart-filter-select"
          value={symFilter}
          onChange={(e) => setSymFilter(e.target.value)}
        >
          <option value="">All symbols ({symbols.length})</option>
          {symbols.map((sym) => (
            <option key={sym} value={sym}>
              {sym}
            </option>
          ))}
        </select>
        <span className="chart-filter-count">
          {visible.length} of {positions.length} position{positions.length === 1 ? "" : "s"}
        </span>
        <span className="chart-filter-spacer" />
        <div className="seg seg-sm">
          <button
            className={mode === "tiles" ? "seg-on" : ""}
            onClick={() => setMode("tiles")}
            title="Tiles — a price chart panel per position"
          >
            Tiles
          </button>
          <button
            className={mode === "list" ? "seg-on" : ""}
            onClick={() => setMode("list")}
            title="List — one row per position: dates, shares, prices, realized G/L and value today"
          >
            List
          </button>
        </div>
      </div>

      {mode === "tiles" ? (
        <div className="chart-grid">
          {rows.map(({ p, seqLabel }) => (
            <SymbolChart
              key={`${p.symbol}-${p.openMs}-${seqLabel ?? ""}`}
              symbol={p.symbol}
              transactions={p.txns}
              openMs={p.openMs}
              closed={p.closed}
              seqLabel={seqLabel}
              initialQuote={quotes?.[p.symbol.toUpperCase()] ?? null}
            />
          ))}
        </div>
      ) : (
        <PositionList rows={rows} quotes={quotes} />
      )}

      <div className="chart-caption">
        {mode === "tiles" ? (
          <>
            Each panel is one round-trip position (a symbol traded more than once appears as
            multiple panels, ordered by buy date). The line connects your executed fill
            prices — E*TRADE provides no historical price (OHLC) data, so it is reconstructed
            from your own trades. Use a panel's “Quote” button to overlay the current price
            and compute unrealized G/L.
          </>
        ) : (
          <>
            One row per round-trip position, same set as the tiles. “Realized” is what you
            actually made; “If kept” is what the same position would have returned had you
            held every share to today's price — so the two columns read side by side as sold
            versus held. “If kept” needs live quotes (the “$” button in the toolbar).
          </>
        )}
      </div>
    </div>
  );
}

/**
 * List view: one row per round-trip position. Same positions and figures as the
 * tiles, in a scannable table — entry/exit dates, size, average fill prices,
 * realized G/L and what the shares are worth at the live quote.
 */
function PositionList({ rows, quotes }: { rows: Row[]; quotes?: Record<string, Quote> }) {
  // One clock for the whole table so open positions' holding periods agree.
  const nowMs = Date.now();
  const summaries = rows.map(({ p, seqLabel }) => ({
    p,
    seqLabel,
    s: summarize(p, quotes?.[p.symbol.toUpperCase()] ?? null, nowMs),
  }));

  const totalRealized = summaries.reduce((a, r) => a + (r.s.sellCount > 0 ? r.s.realized : 0), 0);
  const quoted = summaries.filter((r) => r.s.ifKeptGain !== null);
  const totalIfKept = quoted.reduce((a, r) => a + (r.s.ifKeptGain ?? 0), 0);
  const anyIncomplete = summaries.some((r) => r.s.sellCount > 0 && !r.s.realizedComplete);

  return (
    <div className="table-wrap">
      <table className="txn-table pnl-table">
        <thead>
          <tr>
            <Th label="Symbol" tip="Ticker symbol, with #n when the symbol was traded in more than one round-trip position. Click it to open the security on E*TRADE." />
            <Th label="Status" tip="Open — shares are still held. Closed — the position was fully exited." />
            <Th label="Bought" tip="Date of the first buy in this position. “—” means the opening buy is outside the selected date range." />
            <Th label="Sold" tip="Date of the last sell in this position. “—” means nothing has been sold yet." />
            <Th num label="Investment length" tip="How long the money was invested: first buy to last sell. For a position still open the clock is still running, so it is measured to today and marked “so far”. “—” when the opening buy is outside the date range, since the entry date is then unknown." />
            <Th num label="Shares" tip="Shares bought into this position (or shares sold, when the opening buy is outside the range). Shares still held are noted alongside when they differ." />
            <Th num label="Avg buy" tip="Average cash paid per share, commissions and fees included." />
            <Th num label="Avg sell" tip="Average cash received per share, net of commissions and fees." />
            <Th num label="Realized" tip="Realized gain or loss on the shares sold, FIFO. A “*” flags a position whose matching buys fall outside the date range, so the basis is incomplete." />
            <Th num label="If kept" tip="What you would have realized had you kept the whole position: today's quote on every share bought, less what you paid. When the opening buy is outside the date range there is no cost basis, so it compares today's price against the proceeds you received instead — i.e. holding versus having sold. Needs live quotes." />
          </tr>
        </thead>
        <tbody>
          {summaries.map(({ p, seqLabel, s }) => (
            <tr key={`${p.symbol}-${p.openMs}-${seqLabel ?? ""}`}>
              <td className="sym">
                <span
                  className="sym-link"
                  onClick={() => openSymbol(p.symbol)}
                  title={`Open ${p.symbol} on E*TRADE`}
                >
                  {p.symbol}
                </span>
                {seqLabel && <span className="symbol-seq"> {seqLabel}</span>}
              </td>
              <td>
                <span className={`pos-badge ${p.closed ? "pos-closed" : "pos-open"}`}>
                  {p.closed ? "Closed" : "Open"}
                </span>
              </td>
              <td title={s.buyCount > 1 ? `${s.buyCount} buys in this position` : undefined}>
                {s.boughtMs === null ? "—" : fmtDate(s.boughtMs)}
                {s.buyCount > 1 && <span className="list-more"> +{s.buyCount - 1}</span>}
              </td>
              <td title={s.sellCount > 1 ? `${s.sellCount} sells in this position` : undefined}>
                {s.soldMs === null ? "—" : fmtDate(s.soldMs)}
                {s.sellCount > 1 && <span className="list-more"> +{s.sellCount - 1}</span>}
              </td>
              <td
                className="num"
                title={
                  s.heldMs === null
                    ? undefined
                    : `${Math.round(s.heldMs / DAY_MS).toLocaleString()} days` +
                      (s.open ? " and counting" : "")
                }
              >
                {s.boughtMs === null ? "—" : fmtDuration(s.boughtMs, s.exitMs)}
                {s.heldMs !== null && s.open && <span className="list-more"> so far</span>}
              </td>
              <td className="num">
                {fmtNum(s.sharesBought > 0 ? s.sharesBought : s.sharesSold)}
                {s.open && Math.abs(s.sharesHeld - s.sharesBought) > 1e-9 && (
                  <span className="list-more"> · {fmtNum(s.sharesHeld)} held</span>
                )}
              </td>
              <td className="num">{s.sharesBought > 0 ? fmtMoney(s.avgBuyPrice) : "—"}</td>
              <td className="num">{s.sharesSold > 0 ? fmtMoney(s.avgSellPrice) : "—"}</td>
              <td className={`num ${s.realized < 0 ? "neg" : "pos"}`}>
                {s.sellCount > 0 ? fmtSigned(s.realized) : "—"}
                {s.sellCount > 0 && !s.realizedComplete && (
                  <span className="pnl-flag" title="Cost basis incomplete — the matching buys are outside this date range. Widen the range for an accurate figure.">
                    {" "}*
                  </span>
                )}
              </td>
              <td className={`num ${s.ifKeptGain !== null && s.ifKeptGain < 0 ? "neg" : "pos"}`}>
                {s.ifKeptGain === null ? (
                  "—"
                ) : (
                  <span
                    title={
                      `${fmtNum(s.basisKnown ? s.sharesBought : s.sharesSold)} shares worth ` +
                      `${fmtMoney(s.ifKeptValue ?? 0)} today vs ` +
                      `${fmtMoney(s.basisKnown ? s.invested : s.proceeds)} ` +
                      (s.basisKnown ? "invested" : "received when sold")
                    }
                  >
                    {fmtSigned(s.ifKeptGain)}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="txn-foot">
            <td colSpan={8}>
              Totals across {summaries.length} position{summaries.length === 1 ? "" : "s"}
              {quoted.length < summaries.length && (
                <span className="list-more">
                  {" "}
                  · “If kept” covers the {quoted.length} with a live quote
                </span>
              )}
              {anyIncomplete && (
                <span className="pnl-flag" title="One or more positions have an incomplete cost basis.">
                  {" "}*
                </span>
              )}
            </td>
            <td className={`num ${totalRealized < 0 ? "neg" : "pos"}`}>{fmtSigned(totalRealized)}</td>
            <td
              className={`num ${totalIfKept < 0 ? "neg" : "pos"}`}
              title="What every position above would have returned had it been kept in full."
            >
              {quoted.length > 0 ? fmtSigned(totalIfKept) : "—"}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** One round-trip position's faceted chart panel. */
function SymbolChart({
  symbol,
  transactions,
  openMs,
  closed,
  seqLabel,
  initialQuote,
}: {
  symbol: string;
  transactions: Transaction[];
  openMs: number;
  closed: boolean;
  seqLabel: string | null;
  initialQuote: Quote | null;
}) {
  const [quote, setQuote] = useState<Quote | null>(initialQuote);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  // Pick up a quote fetched globally after this panel mounted.
  useEffect(() => {
    if (initialQuote) setQuote(initialQuote);
  }, [initialQuote]);
  const [hover, setHover] = useState<{ p: Point; x: number; y: number } | null>(null);

  const points: Point[] = useMemo(
    () =>
      transactions
        .filter((t) => t.price > 0 && (t.side === "buy" || t.side === "sell"))
        .map((t) => ({
          ms: t.dateMs,
          price: t.price,
          qty: Math.abs(t.quantity),
          side: t.side as "buy" | "sell",
          txn: t,
        }))
        .sort((a, b) => a.ms - b.ms),
    [transactions],
  );

  const pnl = useMemo(() => {
    const quotes = quote && quote.lastPrice > 0 ? { [symbol]: quote } : undefined;
    return computePnl(transactions, quotes).bySymbol.find((s) => s.symbol === symbol) ?? null;
  }, [transactions, symbol, quote]);

  // Click-to-value: what the position is worth at the current quote. For an open
  // position that's the live value of the shares still held; for a closed one
  // it's the "what if I'd never sold" value of every share originally bought.
  //
  // A position need not have both sides in the fetched range: with no sell it is
  // simply still open, and with no buy (the shares were acquired before the range)
  // there is no cost basis to project from — so that case is valued against the
  // sale proceeds instead of an invented basis of zero, which is what previously
  // made the panel render an all-zeros valuation.
  const [showVal, setShowVal] = useState(false);
  const valuation = useMemo(() => {
    if (!quote || quote.lastPrice <= 0) return null;
    const price = quote.lastPrice;
    const buys = transactions.filter((t) => t.side === "buy" && t.price > 0);
    const sells = transactions.filter((t) => t.side === "sell" && t.price > 0);
    const sharesBought = buys.reduce((a, t) => a + Math.abs(t.quantity), 0);
    const investedCost = buys.reduce((a, t) => a + cashFor(t), 0);
    const sharesSold = sells.reduce((a, t) => a + Math.abs(t.quantity), 0);
    const proceeds = sells.reduce((a, t) => a + cashFor(t), 0);
    const sharesHeld = pnl?.sharesHeld ?? 0;
    const isOpen = sharesHeld > 1e-9;
    const heldValue = sharesHeld * price;
    const heldCost = pnl?.openCostBasis ?? 0;
    // Cost basis is only projectable when the opening buys are in range.
    const basisKnown = sharesBought > 1e-9;
    const soldValueNow = sharesSold * price;
    // Nothing quantifiable on either side — don't show an empty panel.
    if (!isOpen && !basisKnown && sharesSold <= 1e-9) return null;
    return {
      price,
      isOpen,
      basisKnown,
      sharesHeld,
      heldValue,
      heldCost,
      heldUnreal: heldValue - heldCost,
      sharesBought,
      investedCost,
      ifHeldAllValue: sharesBought * price,
      ifHeldAllGain: sharesBought * price - investedCost,
      sharesSold,
      proceeds,
      soldValueNow,
      soldVsProceeds: soldValueNow - proceeds,
      realized: pnl?.realizedGain ?? 0,
    };
  }, [quote, transactions, pnl]);

  const geom = useMemo(() => {
    if (points.length === 0) return null;
    const times = points.map((p) => p.ms);
    const prices = points.map((p) => p.price);
    if (quote && quote.lastPrice > 0) {
      times.push(quote.timeMs);
      prices.push(quote.lastPrice);
    }
    let tMin = Math.min(...times);
    let tMax = Math.max(...times);
    if (tMin === tMax) {
      tMin -= 86400000;
      tMax += 86400000;
    }
    const pMin = Math.min(...prices);
    const pMax = Math.max(...prices);
    const pad = (pMax - pMin) * 0.1 || pMax * 0.05 || 1;
    const yMin = Math.max(0, pMin - pad);
    const yMax = pMax + pad;

    const plotW = W - PAD.left - PAD.right;
    const plotH = H - PAD.top - PAD.bottom;
    const xOf = (ms: number) => PAD.left + ((ms - tMin) / (tMax - tMin || 1)) * plotW;
    const yOf = (price: number) => PAD.top + plotH - ((price - yMin) / (yMax - yMin || 1)) * plotH;
    const maxQty = Math.max(...points.map((p) => p.qty), 1);
    const rOf = (qty: number) => 3 + Math.sqrt(qty / maxQty) * 5;

    const linePath = points
      .map((p, i) => `${i === 0 ? "M" : "L"}${xOf(p.ms).toFixed(1)},${yOf(p.price).toFixed(1)}`)
      .join(" ");
    const yTicks = Array.from({ length: 4 }, (_, i) => {
      const v = yMin + ((yMax - yMin) * i) / 3;
      return { v, y: yOf(v) };
    });
    const xTicks = [tMin, tMax].map((ms, i) => ({
      ms,
      x: xOf(ms),
      anchor: i === 0 ? "start" : "end",
    }));
    return { xOf, yOf, rOf, linePath, yTicks, xTicks };
  }, [points, quote]);

  async function loadQuote() {
    setQuoteErr(null);
    try {
      setQuote(await api.getQuote(symbol));
    } catch (e) {
      setQuoteErr(String(e));
    }
  }

  return (
    <div className="symbol-card">
      <div className="symbol-card-head">
        <span
          className="symbol-name sym-link"
          onClick={() => openSymbol(symbol)}
          title={`Open ${symbol} on E*TRADE`}
        >
          {symbol}
          {seqLabel && <span className="symbol-seq"> {seqLabel}</span>}
        </span>
        <span className={`pos-badge ${closed ? "pos-closed" : "pos-open"}`}>
          {closed ? "Closed" : "Open"}
        </span>
        <span className="symbol-spacer" />
        <span className="symbol-meta">
          {points.some((p) => p.side === "buy") ? "opened" : "sold"} {fmtDate(openMs)} ·{" "}
          {points.length} trades
        </span>
        <button className="btn-ghost btn-xs" onClick={loadQuote}>
          Quote
        </button>
      </div>

      <div className="symbol-stats">
        {pnl && pnl.sells > 0 && (
          <span>
            Realized{" "}
            <span className={pnl.realizedGain < 0 ? "neg" : "pos"}>{fmtSigned(pnl.realizedGain)}</span>
            {!pnl.realizedComplete && (
              <span className="pnl-flag" title="Cost basis incomplete — widen the date range.">
                {" "}*
              </span>
            )}
          </span>
        )}
        {pnl && pnl.sharesHeld > 0 && (
          <span>
            {pnl.sharesHeld.toLocaleString()} held @ {fmtMoney(pnl.avgOpenCost)}
          </span>
        )}
        {pnl && pnl.unrealizedGain !== undefined && (
          <span>
            Unrealized{" "}
            <span className={pnl.unrealizedGain < 0 ? "neg" : "pos"}>{fmtSigned(pnl.unrealizedGain)}</span>
          </span>
        )}
        {quote && (
          <span className="symbol-quote">
            Last {fmtMoney(quote.lastPrice)}
          </span>
        )}
        {quoteErr && <span className="chart-quote-err">{quoteErr}</span>}
      </div>

      <div className="chart-host" onMouseLeave={() => setHover(null)}>
        {geom && (
          <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto" }}>
            {geom.yTicks.map((t, i) => (
              <g key={i}>
                <line x1={PAD.left} x2={W - PAD.right} y1={t.y} y2={t.y} stroke="var(--border)" strokeWidth={1} opacity={0.4} />
                <text x={PAD.left - 6} y={t.y + 4} fill="var(--text-dim)" fontSize={10} textAnchor="end">
                  {fmtMoney(t.v)}
                </text>
              </g>
            ))}
            {geom.xTicks.map((t, i) => (
              <text
                key={i}
                x={t.x}
                y={H - PAD.bottom + 18}
                fill="var(--text-dim)"
                fontSize={10}
                textAnchor={t.anchor as "start" | "end"}
              >
                {fmtDate(t.ms)}
              </text>
            ))}

            <path d={geom.linePath} fill="none" stroke="var(--text-dim)" strokeWidth={1.5} opacity={0.6} />

            {quote && quote.lastPrice > 0 && (
              <g style={{ cursor: "pointer" }} onClick={() => setShowVal((v) => !v)}>
                <title>Click to value this position at the current price</title>
                {/* Wide transparent hit area so the thin line is easy to click. */}
                <line
                  x1={PAD.left}
                  x2={W - PAD.right}
                  y1={geom.yOf(quote.lastPrice)}
                  y2={geom.yOf(quote.lastPrice)}
                  stroke="transparent"
                  strokeWidth={12}
                />
                <line
                  x1={PAD.left}
                  x2={W - PAD.right}
                  y1={geom.yOf(quote.lastPrice)}
                  y2={geom.yOf(quote.lastPrice)}
                  stroke="var(--accent-alt)"
                  strokeWidth={showVal ? 1.6 : 1}
                  strokeDasharray="4 4"
                  opacity={showVal ? 1 : 0.8}
                />
              </g>
            )}

            {points.map((p, i) => {
              const x = geom.xOf(p.ms);
              const y = geom.yOf(p.price);
              const r = geom.rOf(p.qty);
              const color = p.side === "buy" ? "var(--buy)" : "var(--sell)";
              const tri =
                p.side === "buy"
                  ? `${x},${y - r} ${x - r},${y + r} ${x + r},${y + r}`
                  : `${x},${y + r} ${x - r},${y - r} ${x + r},${y - r}`;
              return (
                <polygon
                  key={i}
                  points={tri}
                  fill={color}
                  stroke="var(--bg-deep)"
                  strokeWidth={1}
                  opacity={0.92}
                  onMouseEnter={() => setHover({ p, x, y })}
                />
              );
            })}

            {hover && <circle cx={hover.x} cy={hover.y} r={3} fill="var(--text)" pointerEvents="none" />}
          </svg>
        )}

        {hover && (
          <div className="chart-tooltip" style={tooltipStyle(hover.x, hover.y)}>
            <div className="chart-tooltip-title">
              <span className={`badge badge-${hover.p.side}`}>{hover.p.txn.transactionType}</span> {symbol}
            </div>
            <div className="chart-tooltip-time">{fmtDate(hover.p.ms)}</div>
            <div className="chart-tooltip-value">
              {hover.p.qty.toLocaleString()} @ {fmtMoney(hover.p.price)}
            </div>
            <div className="chart-tooltip-value">{fmtMoney(hover.p.txn.amount)}</div>
          </div>
        )}

        {showVal && valuation && (
          <div className="chart-valuation">
            <div className="chart-valuation-head">
              <span>
                At {fmtMoney(valuation.price)} · {valuation.isOpen ? "open" : "closed"}
              </span>
              <span
                className="chart-valuation-close"
                onClick={() => setShowVal(false)}
                title="Close"
              >
                ×
              </span>
            </div>
            {valuation.isOpen ? (
              <>
                <div className="chart-valuation-row">
                  <span>{valuation.sharesHeld.toLocaleString()} shares held</span>
                  <span className="v">{fmtMoney(valuation.heldValue)}</span>
                </div>
                <div className="chart-valuation-row">
                  <span>Cost basis</span>
                  <span className="v">{fmtMoney(valuation.heldCost)}</span>
                </div>
                <div className="chart-valuation-row">
                  <span>Unrealized</span>
                  <span className={`v ${valuation.heldUnreal < 0 ? "neg" : "pos"}`}>
                    {fmtSigned(valuation.heldUnreal)}
                  </span>
                </div>
                {valuation.sharesSold > 0 && (
                  <>
                    <div className="chart-valuation-note">If you'd never sold any:</div>
                    <div className="chart-valuation-row">
                      <span>{valuation.sharesBought.toLocaleString()} shares worth</span>
                      <span className="v">{fmtMoney(valuation.ifHeldAllValue)}</span>
                    </div>
                    <div className="chart-valuation-row">
                      <span>vs {fmtMoney(valuation.investedCost)} invested</span>
                      <span className={`v ${valuation.ifHeldAllGain < 0 ? "neg" : "pos"}`}>
                        {fmtSigned(valuation.ifHeldAllGain)}
                      </span>
                    </div>
                  </>
                )}
              </>
            ) : valuation.basisKnown ? (
              <>
                <div className="chart-valuation-row">
                  <span>Realized (actual)</span>
                  <span className={`v ${valuation.realized < 0 ? "neg" : "pos"}`}>
                    {fmtSigned(valuation.realized)}
                  </span>
                </div>
                <div className="chart-valuation-note">If you'd never sold:</div>
                <div className="chart-valuation-row">
                  <span>{valuation.sharesBought.toLocaleString()} shares worth</span>
                  <span className="v">{fmtMoney(valuation.ifHeldAllValue)}</span>
                </div>
                <div className="chart-valuation-row">
                  <span>vs {fmtMoney(valuation.investedCost)} invested</span>
                  <span className={`v ${valuation.ifHeldAllGain < 0 ? "neg" : "pos"}`}>
                    {fmtSigned(valuation.ifHeldAllGain)}
                  </span>
                </div>
              </>
            ) : (
              /* Sold out of shares bought before this date range: no cost basis to
                 project, so the honest comparison is proceeds vs. today's price. */
              <>
                <div className="chart-valuation-note">
                  Opening buy is outside this date range — cost basis unknown.
                </div>
                <div className="chart-valuation-row">
                  <span>{valuation.sharesSold.toLocaleString()} shares sold for</span>
                  <span className="v">{fmtMoney(valuation.proceeds)}</span>
                </div>
                <div className="chart-valuation-row">
                  <span>Worth today</span>
                  <span className="v">{fmtMoney(valuation.soldValueNow)}</span>
                </div>
                <div className="chart-valuation-row">
                  <span>If you'd never sold</span>
                  <span className={`v ${valuation.soldVsProceeds < 0 ? "neg" : "pos"}`}>
                    {fmtSigned(valuation.soldVsProceeds)}
                  </span>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
