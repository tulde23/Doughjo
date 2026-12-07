import type { Side, Transaction } from "./types";
import type { SellRealization } from "./pnl";

/** RFC-4180 field escaping: quote fields containing comma, quote, or newline. */
function esc(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/**
 * Serialize the full transaction set (all types, all years) to CSV, including
 * the FIFO realized gain/loss for sell rows. Newest first.
 */
export function transactionsToCsv(
  txns: Transaction[],
  realized: Record<string, SellRealization>,
): string {
  const header = [
    "Date",
    "TimestampMs",
    "Type",
    "Side",
    "Symbol",
    "SecurityType",
    "Quantity",
    "Price",
    "Amount",
    "Fee",
    "RealizedGainLoss",
    "CostBasisComplete",
    "Description",
  ];
  const rows = [...txns]
    .sort((a, b) => b.dateMs - a.dateMs)
    .map((t) => {
      const r = t.side === "sell" ? realized[t.transactionId] : undefined;
      return [
        t.dateMs ? new Date(t.dateMs).toISOString().slice(0, 10) : "",
        String(t.dateMs),
        t.transactionType,
        t.side,
        t.symbol,
        t.securityType,
        String(t.quantity),
        String(t.price),
        String(t.amount),
        String(t.fee),
        r ? r.realizedGain.toFixed(2) : "",
        r ? (r.complete ? "yes" : "no") : "",
        t.description,
      ]
        .map((x) => esc(String(x)))
        .join(",");
    });
  return [header.join(","), ...rows].join("\r\n");
}

// ── CSV import (E*TRADE transaction exports) ────────────────────────────────

export interface ParseResult {
  transactions: Transaction[];
  /** Rows in the file that produced a transaction. */
  parsed: number;
  /** True if a recognizable header row was located. */
  headerFound: boolean;
  /** Rows skipped because they had no symbol AND no amount (e.g. blank/footer). */
  skipped: number;
}

/** Split one CSV line into fields, honoring quotes and escaped quotes. */
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else q = false;
      } else cur += c;
    } else if (c === ",") {
      out.push(cur);
      cur = "";
    } else if (c === '"') {
      q = true;
    } else cur += c;
  }
  out.push(cur);
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Index of the first header whose normalized name contains any keyword. */
function findCol(headers: string[], keywords: string[]): number {
  const n = headers.map(norm);
  for (let i = 0; i < n.length; i++) {
    if (keywords.some((k) => n[i].includes(k))) return i;
  }
  return -1;
}

/** Parse a money/number string: strips $ and commas, treats (x) as negative. */
function parseNum(raw: string | undefined): number {
  if (!raw) return 0;
  let s = raw.trim();
  if (!s) return 0;
  const neg = /^\(.*\)$/.test(s);
  s = s.replace(/[(),$\s]/g, "");
  const v = parseFloat(s);
  if (!Number.isFinite(v)) return 0;
  return neg ? -v : v;
}

/** Parse common E*TRADE date formats → Unix ms, or 0 if absent/unparseable. */
function parseDateMs(raw: string | undefined): number {
  if (!raw) return 0;
  const s = raw.trim();
  if (!s) return 0;
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/); // MM/DD/YYYY or MM/DD/YY
  if (m) {
    let [, mm, dd, yy] = m;
    let year = Number(yy);
    if (year < 100) year += year < 70 ? 2000 : 1900;
    const t = new Date(year, Number(mm) - 1, Number(dd)).getTime();
    return Number.isFinite(t) ? t : 0;
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); // YYYY-MM-DD
  if (m) {
    const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
    return Number.isFinite(t) ? t : 0;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

function classifySide(type: string, description: string): Side {
  const hay = `${type} ${description}`.toLowerCase();
  if (hay.includes("sold") || hay.includes("sell")) return "sell";
  if (hay.includes("bought") || hay.includes("buy")) return "buy";
  return "other";
}

/**
 * Parse an E*TRADE transactions CSV export into Transactions for import.
 * Tolerant of E*TRADE's variations: skips any preamble lines before the header,
 * matches columns by name (case/format-insensitive), and — per requirement —
 * treats the date as OPTIONAL (rows with no/blank/unparseable date import with
 * dateMs = 0). transactionId is left blank; the backend synthesizes a stable id
 * and dedupes by content.
 */
export function parseEtradeCsv(text: string): ParseResult {
  const lines = text.split(/\r?\n/);
  // Locate the header: first line that looks like column names (has a date-ish
  // column plus a symbol/amount/type column).
  let headerIdx = -1;
  let headers: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const fields = splitCsvLine(lines[i]).map((f) => f.trim());
    const n = fields.map(norm);
    const hasDate = n.some((h) => h.includes("date"));
    const hasTrade = n.some(
      (h) => h.includes("symbol") || h.includes("amount") || h.includes("type") || h.includes("quantity"),
    );
    if (hasDate && hasTrade && fields.length >= 3) {
      headerIdx = i;
      headers = fields;
      break;
    }
  }
  if (headerIdx === -1) {
    return { transactions: [], parsed: 0, headerFound: false, skipped: 0 };
  }

  const col = {
    date: findCol(headers, ["transactiondate", "tradedate", "date"]),
    type: findCol(headers, ["transactiontype", "type", "action"]),
    symbol: findCol(headers, ["symbol", "ticker"]),
    secType: findCol(headers, ["securitytype"]),
    qty: findCol(headers, ["quantity", "qty", "shares"]),
    price: findCol(headers, ["price"]),
    amount: findCol(headers, ["amount", "netamount", "netamt", "value"]),
    fee: findCol(headers, ["commission", "fee", "fees"]),
    desc: findCol(headers, ["description", "memo", "details"]),
  };

  const get = (fields: string[], idx: number) => (idx >= 0 && idx < fields.length ? fields[idx] : "");

  const transactions: Transaction[] = [];
  let skipped = 0;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const f = splitCsvLine(lines[i]).map((x) => x.trim());
    const symbol = get(f, col.symbol).toUpperCase();
    const amount = parseNum(get(f, col.amount));
    const qty = parseNum(get(f, col.qty));
    const type = get(f, col.type);
    const description = get(f, col.desc);
    // Skip obvious non-rows (footers, totals) with no symbol and no amount.
    if (!symbol && amount === 0 && qty === 0 && !type) {
      skipped++;
      continue;
    }
    transactions.push({
      transactionId: "",
      dateMs: parseDateMs(get(f, col.date)),
      transactionType: type,
      description,
      symbol,
      securityType: get(f, col.secType),
      side: classifySide(type, description),
      quantity: Math.abs(qty),
      price: parseNum(get(f, col.price)),
      amount,
      fee: parseNum(get(f, col.fee)),
    });
  }

  return { transactions, parsed: transactions.length, headerFound: true, skipped };
}
