// Realized / unrealized profit-and-loss computed from the transaction list.
//
// Method: FIFO cost-basis matching. Each sell consumes the earliest unsold buy
// lots of the same symbol; realized gain = proceeds − cost basis of the matched
// shares. We use each transaction's `amount` (actual net cash, fees included)
// when present, falling back to price×qty ± fee otherwise. Dollar-based matching
// means equities and options both work (the option ×100 multiplier is already
// baked into the cash amount), though per-share figures for options reflect the
// contract, not the underlying.
//
// Honesty note: if a sell's matching buys happened before the fetched date
// range, the cost basis is incomplete — those sells are flagged `complete:false`
// and excluded symbols are surfaced via `anyIncomplete` so the UI can warn.

import type { Quote, Transaction } from "./types";

export interface SellRealization {
  /** Proceeds − cost basis for the matched shares. */
  realizedGain: number;
  proceeds: number;
  costBasis: number;
  matchedQty: number;
  sellQty: number;
  /** False when some sold shares had no matching buy lot in range. */
  complete: boolean;
}

export interface SymbolPnl {
  symbol: string;
  realizedGain: number;
  realizedComplete: boolean;
  sells: number;
  /** Open position remaining after FIFO matching. */
  sharesHeld: number;
  openCostBasis: number;
  avgOpenCost: number;
  /** Set only when a live quote was supplied for the symbol. */
  marketValue?: number;
  unrealizedGain?: number;
}

export interface PnlResult {
  /** Keyed by transactionId — realized result for each sell. */
  bySell: Record<string, SellRealization>;
  bySymbol: SymbolPnl[];
  totalRealized: number;
  anyIncomplete: boolean;
}

/**
 * Actual dollars moved by a transaction, always positive. Exported so the charts
 * can value a position with the same basis the P&L uses — `amount` is sometimes
 * absent on a row, and falling back to price×qty keeps totals off zero.
 */
export function cashFor(t: Transaction): number {
  if (t.amount && Math.abs(t.amount) > 0) return Math.abs(t.amount);
  const gross = Math.abs(t.price * t.quantity);
  const fee = Math.abs(t.fee);
  return t.side === "buy" ? gross + fee : Math.max(0, gross - fee);
}

const EPS = 1e-9;

export function computePnl(
  transactions: Transaction[],
  quotes?: Record<string, Quote>,
): PnlResult {
  const bySell: Record<string, SellRealization> = {};
  const groups = new Map<string, Transaction[]>();
  for (const t of transactions) {
    if (!t.symbol) continue;
    if (t.side !== "buy" && t.side !== "sell") continue;
    const arr = groups.get(t.symbol);
    if (arr) arr.push(t);
    else groups.set(t.symbol, [t]);
  }

  const bySymbol: SymbolPnl[] = [];
  let totalRealized = 0;
  let anyIncomplete = false;

  for (const [symbol, txns] of groups) {
    // Oldest first so buys precede the sells that consume them.
    const sorted = [...txns].sort((a, b) => a.dateMs - b.dateMs);
    const lots: Array<{ qty: number; costPerShare: number }> = [];
    let realizedGain = 0;
    let realizedComplete = true;
    let sells = 0;

    for (const t of sorted) {
      const qty = Math.abs(t.quantity);
      if (qty <= EPS) continue;
      const cash = cashFor(t);

      if (t.side === "buy") {
        lots.push({ qty, costPerShare: cash / qty });
        continue;
      }

      // Sell: consume buy lots FIFO.
      sells++;
      let remaining = qty;
      let matchedCost = 0;
      let matchedQty = 0;
      while (remaining > EPS && lots.length > 0) {
        const lot = lots[0];
        const take = Math.min(remaining, lot.qty);
        matchedCost += take * lot.costPerShare;
        matchedQty += take;
        lot.qty -= take;
        remaining -= take;
        if (lot.qty <= EPS) lots.shift();
      }

      const complete = remaining <= EPS;
      // Proceeds attributable to the matched portion only.
      const matchedProceeds = cash * (matchedQty / qty);
      const gain = matchedProceeds - matchedCost;
      bySell[t.transactionId] = {
        realizedGain: gain,
        proceeds: matchedProceeds,
        costBasis: matchedCost,
        matchedQty,
        sellQty: qty,
        complete,
      };
      realizedGain += gain;
      if (!complete) {
        realizedComplete = false;
        anyIncomplete = true;
      }
    }

    const sharesHeld = lots.reduce((s, l) => s + l.qty, 0);
    const openCostBasis = lots.reduce((s, l) => s + l.qty * l.costPerShare, 0);
    const sp: SymbolPnl = {
      symbol,
      realizedGain,
      realizedComplete,
      sells,
      sharesHeld,
      openCostBasis,
      avgOpenCost: sharesHeld > EPS ? openCostBasis / sharesHeld : 0,
    };
    const q = quotes?.[symbol];
    if (q && q.lastPrice > 0 && sharesHeld > EPS) {
      sp.marketValue = sharesHeld * q.lastPrice;
      sp.unrealizedGain = sp.marketValue - openCostBasis;
    }
    bySymbol.push(sp);
    totalRealized += realizedGain;
  }

  bySymbol.sort((a, b) => b.realizedGain - a.realizedGain);
  return { bySell, bySymbol, totalRealized, anyIncomplete };
}
