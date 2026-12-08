import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  Account,
  AccountBalance,
  AuthStatus,
  CacheStats,
  Position,
  Quote,
  SetupReport,
  Transaction,
  TransactionsResult,
  Watchlist,
} from "./types";

// Tauri 2 converts snake_case Rust arg names to camelCase when receiving from
// JS, so every key in the invoke(..., { ... }) object below MUST be camelCase.

/**
 * Pushed quote-stream event (mirrors the Rust `QuoteEvent`). An `error` whose
 * message is an AUTH_EXPIRED one means the stream has already stopped.
 */
export type QuoteEvent =
  | { event: "quotes"; data: { quotes: Quote[] } }
  | { event: "error"; data: { message: string } };

export const api = {
  /** Read the API keys from Keylo into memory (moving any old local copy there). */
  loadApiKeys: () => invoke<boolean>("load_api_keys"),
  /** Startup check: read both E*TRADE entries from Keylo and report each one's state. */
  checkKeyloSetup: () => invoke<SetupReport>("check_keylo_setup"),
  /** The Keylo entry name holding the API keys. */
  getKeyloApi: () => invoke<string>("get_keylo_api"),
  /** Doughjo's data folder (database, sign-in log). */
  getDataDir: () => invoke<string>("get_data_dir"),
  getAuthStatus: () => invoke<AuthStatus>("get_auth_status"),
  saveCredentials: (consumerKey: string, consumerSecret: string) =>
    invoke<void>("save_credentials", { consumerKey, consumerSecret }),

  startAuthorization: () => invoke<string>("start_authorization"),
  completeAuthorization: (verifier: string) =>
    invoke<AuthStatus>("complete_authorization", { verifier }),
  /**
   * Sign in hands-free: the E*TRADE login comes from Keylo, a hidden window signs
   * in and approves, and the verification code is captured automatically.
   * Progress messages arrive as `auto-auth-status` events.
   */
  autoAuthorize: () => invoke<AuthStatus>("auto_authorize"),
  getKeyloLogin: () => invoke<string>("get_keylo_login"),
  setKeyloLogin: (name: string) => invoke<string>("set_keylo_login", { name }),
  disconnect: () => invoke<AuthStatus>("disconnect"),

  listAccounts: () => invoke<Account[]>("list_accounts"),
  fetchTransactions: (accountIdKey: string, startDate?: string, endDate?: string) =>
    invoke<TransactionsResult>("fetch_transactions", {
      accountIdKey,
      startDate: startDate ?? null,
      endDate: endDate ?? null,
    }),
  loadCachedTransactions: (accountIdKey: string) =>
    invoke<TransactionsResult>("load_cached_transactions", { accountIdKey }),
  syncTransactions: (accountIdKey: string) =>
    invoke<CacheStats>("sync_transactions", { accountIdKey }),
  importTransactions: (accountIdKey: string, transactions: Transaction[]) =>
    invoke<CacheStats>("import_transactions", { accountIdKey, transactions }),
  updateTransaction: (accountIdKey: string, transactionId: string, transaction: Transaction) =>
    invoke<CacheStats>("update_transaction", { accountIdKey, transactionId, transaction }),
  deleteTransaction: (accountIdKey: string, transactionId: string) =>
    invoke<CacheStats>("delete_transaction", { accountIdKey, transactionId }),
  readTextFile: (path: string) => invoke<string>("read_text_file", { path }),
  getQuote: (symbol: string) => invoke<Quote>("get_quote", { symbol }),
  getQuotes: (symbols: string[]) => invoke<Quote[]>("get_quotes", { symbols }),

  /**
   * Start the backend quote loop; batches arrive on `channel` (first one
   * immediately, then every 15s). Returns a stream id for the two calls below.
   * Replaces the old browser-side setInterval poll.
   */
  quoteStream: (symbols: string[], channel: Channel<QuoteEvent>) =>
    invoke<number>("quote_stream", { symbols, channel }),
  /** Change what a running stream quotes, without restarting it. */
  quoteStreamSymbols: (id: number, symbols: string[]) =>
    invoke<void>("quote_stream_symbols", { id, symbols }),
  quoteStreamStop: (id: number) => invoke<void>("quote_stream_stop", { id }),
  /** Push cadence in ms — read from the backend so the UI can't misreport it. */
  quoteStreamIntervalMs: () => invoke<number>("quote_stream_interval_ms"),
  getPortfolio: (accountIdKey: string) => invoke<Position[]>("get_portfolio", { accountIdKey }),
  getBalance: (accountIdKey: string, instType: string) =>
    invoke<AccountBalance>("get_balance", { accountIdKey, instType }),
  writeTextFile: (path: string, contents: string) =>
    invoke<void>("write_text_file", { path, contents }),

  // Watchlists are stored locally (E*TRADE exposes no watchlist API). Every
  // mutation returns the full set so the UI refreshes in one round trip.
  listWatchlists: () => invoke<Watchlist[]>("list_watchlists"),
  createWatchlist: (name: string) => invoke<Watchlist[]>("create_watchlist", { name }),
  deleteWatchlist: (name: string) => invoke<Watchlist[]>("delete_watchlist", { name }),
  addWatchlistSymbol: (name: string, symbol: string) =>
    invoke<Watchlist[]>("add_watchlist_symbol", { name, symbol }),
  removeWatchlistSymbol: (name: string, symbol: string) =>
    invoke<Watchlist[]>("remove_watchlist_symbol", { name, symbol }),
};

// ── Date helpers ──────────────────────────────────────────────────────────

/** Format a Date as E*TRADE's MMDDYYYY. */
export function toMmddyyyy(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const yyyy = String(d.getFullYear());
  return `${mm}${dd}${yyyy}`;
}

/** Format an <input type="date"> value (YYYY-MM-DD) to MMDDYYYY. */
export function isoToMmddyyyy(iso: string): string {
  const [yyyy, mm, dd] = iso.split("-");
  return `${mm}${dd}${yyyy}`;
}

/** YYYY-MM-DD for <input type="date">, in local time. */
export function toIsoDate(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}
