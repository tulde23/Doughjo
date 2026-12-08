// TypeScript mirrors of the Rust serde structs in src-tauri/src/models.rs.
// All fields are camelCase (Rust serializes with rename_all = "camelCase").

export type Environment = "sandbox" | "production";

export interface AuthStatus {
  environment: Environment;
  hasCredentials: boolean;
  connected: boolean;
  /** The user logged out: show the signed-out screen, don't sign in on our own. */
  signedOut: boolean;
}

/** One Keylo entry in the startup check (Rust `SetupItem`). */
export interface SetupItem {
  kind: "api" | "login" | "otp";
  secret: string;
  state: "ok" | "missing" | "incomplete" | "unavailable" | "warning" | "unchecked";
  message: string;
}

export interface SetupReport {
  ok: boolean;
  items: SetupItem[];
}

export interface Account {
  accountId: string;
  accountIdKey: string;
  accountType: string;
  accountName: string;
  accountStatus: string;
  institutionType: string;
}

export type Side = "buy" | "sell" | "other";

export interface Transaction {
  transactionId: string;
  /** Unix milliseconds. */
  dateMs: number;
  transactionType: string;
  description: string;
  symbol: string;
  securityType: string;
  side: Side;
  quantity: number;
  price: number;
  amount: number;
  fee: number;
}

export interface TransactionsResult {
  transactions: Transaction[];
  /** Rows the live API returned this fetch. */
  apiCount: number;
  /** Rows the cache returned for the requested range. */
  cachedCount: number;
  /** Span of all cached rows for this account. */
  earliestCachedMs: number | null;
  latestCachedMs: number | null;
  totalCached: number;
  /** Set when the live fetch failed but cached rows were served. */
  apiError: string | null;
}

export interface CacheStats {
  count: number;
  earliestMs: number | null;
  latestMs: number | null;
  /** Rows the API returned during this sync. */
  fetched: number;
  apiError: string | null;
}

export interface Quote {
  symbol: string;
  lastPrice: number;
  changeClose: number;
  changeClosePercentage: number;
  companyName: string;
  timeMs: number;
}

export interface Position {
  symbol: string;
  description: string;
  quantity: number;
  pricePaid: number;
  lastTrade: number;
  marketValue: number;
  totalGain: number;
  totalGainPct: number;
  daysGain: number;
  daysGainPct: number;
  pctOfPortfolio: number;
  dateAcquiredMs: number;
}

export interface AccountBalance {
  cash: number;
  cashAvailableForInvestment: number;
  totalAccountValue: number;
}

/**
 * A symbol on a watchlist. Watchlists are local to this app — E*TRADE's API has
 * no watchlist resource — and are priced with the ordinary quote endpoint.
 */
export interface WatchlistEntry {
  symbol: string;
  /** Unix ms the symbol was added. */
  addedMs: number;
}

export interface Watchlist {
  name: string;
  symbols: WatchlistEntry[];
}

export type ViewMode = "portfolio" | "pnl" | "transactions" | "charts" | "watchlist";
