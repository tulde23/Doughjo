import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, type QuoteEvent } from "./api";
import type {
  Account,
  AccountBalance,
  AuthStatus,
  Position,
  Quote,
  SetupReport,
  Transaction,
  ViewMode,
  Watchlist,
} from "./types";
import { SplashScreen } from "./components/SplashScreen";
import { ConnectView } from "./components/ConnectView";
import { KeyloSetupView } from "./components/KeyloSetupView";
import { SignedOutView } from "./components/SignedOutView";
import { AccountPicker } from "./components/AccountPicker";
import { Toolbar } from "./components/Toolbar";
import { TransactionsTable } from "./components/TransactionsTable";
import { PriceChart } from "./components/PriceChart";
import { PnlSummary } from "./components/PnlSummary";
import { PortfolioView } from "./components/PortfolioView";
import { WatchlistView } from "./components/WatchlistView";
import { Footer } from "./components/Footer";
import { SettingsDialog } from "./components/SettingsDialog";
import { ManualEntryDialog } from "./components/ManualEntryDialog";
import { Snackbar } from "./components/Snackbar";
import { computePnl } from "./pnl";
import { loadUi, loadUiRaw, saveUi } from "./persist";
import {
  DEFAULT_RANGE_DAYS,
  RANGES,
  activeRangeDays,
  isIsoDate,
  isoDaysAgo,
} from "./ranges";
import { parseEtradeCsv, transactionsToCsv } from "./csv";
import { Logo } from "./components/Logo";
import { UpdateBanner } from "./components/UpdateBanner";
import { open, save } from "@tauri-apps/plugin-dialog";

/**
 * Restore the saved date range. A preset is stored as `d<days>` and re-derived
 * against today's date, so "last 90d" stays the last 90 days after a restart
 * rather than freezing on the day it was chosen; a custom range is stored as
 * `start..end` and comes back verbatim. Anything unparseable falls back to the
 * default span.
 */
function restoreRange(): { start: string; end: string } {
  const raw = loadUiRaw("range");
  if (raw) {
    const preset = /^d(\d+)$/.exec(raw);
    if (preset) {
      const days = Number(preset[1]);
      if (RANGES.some((r) => r.days === days)) {
        return { start: isoDaysAgo(days), end: isoDaysAgo(0) };
      }
    } else {
      const [start, end] = raw.split("..");
      if (start && end && isIsoDate(start) && isIsoDate(end) && start <= end) {
        return { start, end };
      }
    }
  }
  return { start: isoDaysAgo(DEFAULT_RANGE_DAYS), end: isoDaysAgo(0) };
}

/** Tabs, in display order — also the allow-list for the restored tab. */
const VIEWS: readonly ViewMode[] = ["portfolio", "pnl", "transactions", "charts", "watchlist"];

/** Recognize backend errors that mean the E*TRADE token is no longer valid. */
function isAuthErr(msg: string): boolean {
  return /AUTH_EXPIRED|invalid access token|reconnect/i.test(msg);
}

/** How long the splash screen shows at startup, at the least. */
const SPLASH_MIN_MS = 5000;

export default function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [splash, setSplash] = useState(true);

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [transactions, setTransactions] = useState<Transaction[]>([]);

  // The date range survives restarts: presets stay relative to today, custom
  // ranges come back as-is (see restoreRange).
  const [startIso, setStartIso] = useState(() => restoreRange().start);
  const [endIso, setEndIso] = useState(() => restoreRange().end);
  useEffect(() => {
    const days = activeRangeDays(startIso, endIso);
    saveUi("range", days !== null ? `d${days}` : `${startIso}..${endIso}`);
  }, [startIso, endIso]);
  const [filter, setFilter] = useState("");
  // The open tab is restored across restarts (see persist.ts).
  const [view, setView] = useState<ViewMode>(() => loadUi("view", VIEWS, "pnl"));
  useEffect(() => saveUi("view", view), [view]);

  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  // Startup-only error (shown on the splash). Runtime notifications go to the snackbar.
  const [bootError, setBootError] = useState<string | null>(null);
  // Startup check found a Keylo entry missing, empty or refused: show the setup page.
  const [setup, setSetup] = useState<SetupReport | null>(null);
  // Splash line while signing in automatically.
  const [splashMsg, setSplashMsg] = useState<string | null>(null);
  // Why the automatic sign-in failed (shown on the connect screen).
  const [connectError, setConnectError] = useState<string | null>(null);
  // Signed out, and the user chose "Other sign-in options".
  const [connectOpen, setConnectOpen] = useState(false);
  const connectErrorRef = useRef<string | null>(null);
  connectErrorRef.current = connectError;
  const [toast, setToast] = useState<{ msg: string; variant: "info" | "error" } | null>(null);
  const toastTimer = useRef<number | null>(null);
  const [cache, setCache] = useState<{ total: number; earliestMs: number | null; latestMs: number | null }>({
    total: 0,
    earliestMs: null,
    latestMs: null,
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [entryDialog, setEntryDialog] = useState<{ mode: "add" } | { mode: "edit"; txn: Transaction } | null>(null);
  const [quotes, setQuotes] = useState<Record<string, Quote>>({});
  // When the last batch landed — drives the footer's "quotes updated" cue.
  const [quotesAt, setQuotesAt] = useState<number | null>(null);
  const [positions, setPositions] = useState<Position[]>([]);
  const [balance, setBalance] = useState<AccountBalance | null>(null);
  const [watchlists, setWatchlists] = useState<Watchlist[]>([]);

  // Transient snackbar notification. Errors linger longer; both auto-dismiss.
  const showToast = useCallback((msg: string, variant: "info" | "error" = "info") => {
    setToast({ msg, variant });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), variant === "error" ? 8000 : 4000);
  }, []);

  // ── Bootstrap ──────────────────────────────────────────────────────────
  // API keys live in Keylo: load them (one approval) before anything signs a
  // request. On failure stay on the splash with a retry rather than falling
  // through to the connect screen, which would ask for keys Keylo already has.
  // The splash stays up at least SPLASH_MIN_MS, even when startup is quicker.
  // A missing, empty or refused Keylo entry stops here on the setup page.
  // Not signed in to E*TRADE but the keys are there: sign in hands-free while the
  // splash shows (progress from the backend's auto-auth-status events). Only a
  // failure lands on the connect screen, with the error shown there.
  // After a logout (s.signedOut) it only runs when the user asks (`force`).
  const autoConnect = useCallback(async (s: AuthStatus, force = false): Promise<AuthStatus> => {
    if (s.connected || !s.hasCredentials || (s.signedOut && !force)) return s;
    setSplashMsg("Signing in to E*TRADE…");
    const un = await listen<string>("auto-auth-status", (e) => setSplashMsg(e.payload));
    try {
      const next = await api.autoAuthorize();
      setConnectError(null);
      return next;
    } catch (e) {
      setConnectError(String(e));
      return s;
    } finally {
      un();
      setSplashMsg(null);
    }
  }, []);

  const boot = useCallback(() => {
    setBootError(null);
    setSetup(null);
    setSplash(true);
    const minimum = new Promise((r) => window.setTimeout(r, SPLASH_MIN_MS));
    const ready = api.checkKeyloSetup().then(async (report) => {
      const s = await api.getAuthStatus();
      // A setup problem goes to the setup page; don't try to sign in first.
      return { report, status: report.ok ? await autoConnect(s) : s };
    });
    Promise.all([ready, minimum])
      .then(([{ report, status: s }]) => {
        setStatus(s);
        if (!report.ok) {
          setSetup(report);
        } else {
          const warn = report.items.find((i) => i.state === "warning");
          if (warn) showToast(warn.message, "error");
        }
        setSplash(false);
      })
      .catch((e) => setBootError(String(e)));
  }, [showToast, autoConnect]);
  useEffect(boot, [boot]);

  // Re-check auth (used after the backend clears an expired token). Signs in
  // again on the splash; the connect screen only shows if that fails. After a
  // failed attempt it doesn't retry on its own (no loop of sign-in windows).
  const signingIn = useRef(false);
  const refreshAuth = useCallback(() => {
    if (signingIn.current) return;
    api
      .getAuthStatus()
      .then(async (s) => {
        if (s.connected || !s.hasCredentials || s.signedOut || connectErrorRef.current || signingIn.current) {
          setStatus(s);
          return;
        }
        signingIn.current = true;
        setSplash(true);
        try {
          setStatus(await autoConnect(s));
        } finally {
          setSplash(false);
          signingIn.current = false;
        }
      })
      .catch(() => {});
  }, [autoConnect]);

  // Load accounts once connected.
  const loadAccounts = useCallback(async () => {
    try {
      const list = await api.listAccounts();
      setAccounts(list);
      // Default to the 401K account when present (matched on type or name),
      // otherwise the first account. A prior manual selection is preserved.
      const is401k = (a: Account) =>
        /401\s?k/i.test(a.accountType) || /401\s?k/i.test(a.accountName);
      const preferred = list.find(is401k) ?? list[0];
      setSelected((cur) => cur ?? preferred?.accountIdKey ?? null);
    } catch (e) {
      const msg = String(e);
      showToast(msg, "error");
      if (isAuthErr(msg)) refreshAuth();
    }
  }, [refreshAuth, showToast]);

  useEffect(() => {
    if (status?.connected) loadAccounts();
    else {
      setAccounts([]);
      setSelected(null);
      setTransactions([]);
    }
  }, [status?.connected, loadAccounts]);

  // Load the account's transactions from the LOCAL CACHE only (no API call).
  // Date filtering happens client-side, so this loads the full cached set once
  // and range changes are instant.
  const loadCached = useCallback(async (accountIdKey: string) => {
    setLoading(true);
    try {
      const res = await api.loadCachedTransactions(accountIdKey);
      setTransactions(res.transactions);
      setCache({ total: res.totalCached, earliestMs: res.earliestCachedMs, latestMs: res.latestCachedMs });
    } catch (e) {
      showToast(String(e), "error");
      setTransactions([]);
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  // Pull E*TRADE's full 3-year window into the local cache, then reload from it.
  // The cache is the source of truth for display; this is the only path that
  // hits the live API.
  const syncHistory = useCallback(async (accountIdKey: string) => {
    setSyncing(true);
    try {
      const stats = await api.syncTransactions(accountIdKey);
      setCache({ total: stats.count, earliestMs: stats.earliestMs, latestMs: stats.latestMs });
      if (stats.apiError && isAuthErr(stats.apiError)) {
        showToast(`Couldn't refresh from E*TRADE — reconnect needed. Showing ${stats.count} cached rows.`, "error");
        refreshAuth();
      } else if (stats.apiError) {
        showToast(`Sync incomplete (${stats.apiError}). Cache holds ${stats.count} rows.`, "error");
      } else {
        showToast(`Synced ${stats.fetched} rows from E*TRADE · ${stats.count} cached total.`);
      }
      await loadCached(accountIdKey);
    } catch (e) {
      const msg = String(e);
      showToast(msg, "error");
      if (isAuthErr(msg)) refreshAuth();
    } finally {
      setSyncing(false);
    }
  }, [refreshAuth, loadCached, showToast]);

  // Live current holdings for the selected account (Portfolio tab). `silent`
  // (used by the live poll) suppresses non-auth error toasts and keeps the last
  // good positions on a transient failure.
  const loadPortfolio = useCallback(
    async (accountIdKey: string, silent = false) => {
      try {
        setPositions(await api.getPortfolio(accountIdKey));
      } catch (e) {
        const msg = String(e);
        if (isAuthErr(msg)) {
          showToast(msg, "error");
          refreshAuth();
        } else if (!silent) {
          setPositions([]);
          showToast(msg, "error");
        }
      }
      // Cash balance is a separate call; a failure here must not wipe the
      // positions we just loaded, so it gets its own try/catch.
      try {
        const instType = accounts.find((a) => a.accountIdKey === accountIdKey)?.institutionType ?? "BROKERAGE";
        setBalance(await api.getBalance(accountIdKey, instType));
      } catch (e) {
        const msg = String(e);
        if (isAuthErr(msg)) {
          showToast(msg, "error");
          refreshAuth();
        } else if (!silent) {
          setBalance(null);
        }
      }
    },
    [accounts, showToast, refreshAuth],
  );

  // On account selection: show cached data instantly, then auto-sync once per
  // account per session so the app is always up to date on startup.
  const syncedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!status?.connected || !selected) {
      setPositions([]);
      setBalance(null);
      return;
    }
    loadCached(selected);
    loadPortfolio(selected);
    if (!syncedRef.current.has(selected)) {
      syncedRef.current.add(selected);
      syncHistory(selected);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, status?.connected]);

  // ── Filtering (all client-side against the cache) ──────────────────────────
  // Buy/sell rows inside the selected date range — what both the Charts tab and
  // the Transactions table start from.
  const inRange = useMemo(() => {
    const startMs = new Date(`${startIso}T00:00:00`).getTime();
    const endMs = new Date(`${endIso}T23:59:59`).getTime();
    return transactions.filter((t) => {
      // Only buy/sell actions — transfers, dividends, interest, fees hidden.
      if (t.side !== "buy" && t.side !== "sell") return false;
      // Undated imported rows (dateMs = 0) bypass the range filter so they
      // always remain visible.
      if (t.dateMs && (t.dateMs < startMs || t.dateMs > endMs)) return false;
      return true;
    });
  }, [transactions, startIso, endIso]);

  // The text filter belongs to the Transactions tab alone — its input lives in
  // that view. The Charts tab has its own symbol picker and is unaffected.
  const tableRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return inRange;
    return inRange.filter(
      (t) =>
        t.symbol.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.transactionType.toLowerCase().includes(q),
    );
  }, [inRange, filter]);

  // Realized P&L is computed from the full fetched set (not the text-filtered
  // view) so FIFO cost basis stays intact even when a filter hides some buys.
  const pnl = useMemo(() => computePnl(transactions, quotes), [transactions, quotes]);

  // Export the entire local cache (all transaction types, all years) to CSV.
  const exportHistory = useCallback(async () => {
    if (transactions.length === 0) {
      showToast("Nothing to export yet — click Sync to download your history first.");
      return;
    }
    try {
      const csv = transactionsToCsv(transactions, pnl.bySell);
      const acct = accounts.find((a) => a.accountIdKey === selected);
      const name = (acct?.accountName || acct?.accountType || "account").replace(/[^\w-]+/g, "_");
      const path = await save({
        defaultPath: `etrade-${name}-transactions.csv`,
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      if (!path) return; // user cancelled
      await api.writeTextFile(path, csv);
      showToast(`Exported ${transactions.length} transactions.`);
    } catch (e) {
      showToast(String(e), "error");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transactions, pnl.bySell, showToast]);

  // Import an E*TRADE transactions CSV export and merge it into the cache.
  // Lets you backfill history older than the API's ~2-year window.
  const importCsv = useCallback(async () => {
    if (!selected) return;
    try {
      const path = await open({ multiple: false, filters: [{ name: "CSV", extensions: ["csv"] }] });
      if (!path || typeof path !== "string") return;
      const text = await api.readTextFile(path);
      const parsed = parseEtradeCsv(text);
      if (!parsed.headerFound) {
        showToast("Couldn't find a recognizable header row in that CSV. Is it an E*TRADE transactions export?", "error");
        return;
      }
      if (parsed.transactions.length === 0) {
        showToast("No transaction rows found in that CSV.");
        return;
      }
      const stats = await api.importTransactions(selected, parsed.transactions);
      setCache({ total: stats.count, earliestMs: stats.earliestMs, latestMs: stats.latestMs });
      showToast(
        `Imported ${stats.fetched} new of ${parsed.transactions.length} rows · ${stats.count} cached total.`,
      );
      await loadCached(selected);
    } catch (e) {
      showToast(String(e), "error");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, loadCached, showToast]);

  // Fetch live quotes for a set of symbols (batched ≤25/request). Results merge
  // into the quote map rather than replacing it, so quoting one watchlist doesn't
  // drop the prices the P&L and chart views are already using.
  const fetchQuotes = useCallback(
    async (symbols: string[], silent = false) => {
      const syms = Array.from(new Set(symbols.map((s) => s.trim().toUpperCase()).filter(Boolean)));
      if (syms.length === 0) {
        if (!silent) showToast("No symbols to quote yet.");
        return;
      }
      try {
        const qs = await api.getQuotes(syms);
        setQuotes((prev) => {
          const next = { ...prev };
          for (const q of qs) next[q.symbol.toUpperCase()] = q;
          return next;
        });
        setQuotesAt(Date.now());
        if (!silent) showToast(`Fetched ${qs.length} of ${syms.length} symbol quotes.`);
      } catch (e) {
        const msg = String(e);
        showToast(msg, "error"); // surface errors even while polling
        if (isAuthErr(msg)) refreshAuth();
      }
    },
    [showToast, refreshAuth],
  );

  // Symbols the account has traded, and symbols on any watchlist. Both get
  // quoted by the toolbar's “$” button and by the live poll.
  const tradedSymbols = useMemo(
    () =>
      Array.from(
        new Set(
          transactions
            .filter((t) => t.symbol && (t.side === "buy" || t.side === "sell"))
            .map((t) => t.symbol),
        ),
      ),
    [transactions],
  );
  const watchedSymbols = useMemo(
    () => Array.from(new Set(watchlists.flatMap((w) => w.symbols.map((s) => s.symbol)))),
    [watchlists],
  );
  const loadQuotes = useCallback(
    (silent = false) => fetchQuotes([...tradedSymbols, ...watchedSymbols], silent),
    [fetchQuotes, tradedSymbols, watchedSymbols],
  );

  // ── Watchlists (local to this app; E*TRADE has no watchlist API) ───────────
  // Loaded once at startup and kept in sync by the mutations below, each of
  // which returns the full set.
  useEffect(() => {
    api.listWatchlists().then(setWatchlists).catch((e) => showToast(String(e), "error"));
  }, [showToast]);

  const mutateWatchlists = useCallback(
    async (run: () => Promise<Watchlist[]>, msg?: string) => {
      try {
        setWatchlists(await run());
        if (msg) showToast(msg);
      } catch (e) {
        showToast(String(e), "error");
      }
    },
    [showToast],
  );

  // ── Live quotes ────────────────────────────────────────────────────────────
  // A backend push stream, not a browser timer: Rust owns the 15s loop and sends
  // each batch over a Channel (see quote_stream.rs). Only runs while connected;
  // stops itself if the token expires (→ reconnect).
  const [polling, setPolling] = useState(false);
  const [streamId, setStreamId] = useState<number | null>(null);
  // Cadence comes from the backend (the loop owns it), so the footer always
  // reports the real interval.
  const [quoteIntervalMs, setQuoteIntervalMs] = useState(15000);
  useEffect(() => {
    api.quoteStreamIntervalMs().then(setQuoteIntervalMs).catch(() => {});
  }, []);

  // Everything the stream should quote: traded symbols plus every watchlist.
  const streamSymbols = useMemo(
    () => [...tradedSymbols, ...watchedSymbols],
    [tradedSymbols, watchedSymbols],
  );
  const streamSymbolsRef = useRef(streamSymbols);
  useEffect(() => {
    streamSymbolsRef.current = streamSymbols;
  }, [streamSymbols]);

  // The Portfolio tab's live refresh rides along on each push, as it did on each
  // timer tick. Held in a ref so switching tabs doesn't restart the stream.
  const onPush = useCallback(() => {
    if (view === "portfolio" && selected) loadPortfolio(selected, true);
  }, [view, selected, loadPortfolio]);
  const onPushRef = useRef(onPush);
  useEffect(() => {
    onPushRef.current = onPush;
  }, [onPush]);

  useEffect(() => {
    if (!polling || !status?.connected) return;
    const channel = new Channel<QuoteEvent>();
    channel.onmessage = (ev) => {
      if (ev.event === "quotes") {
        setQuotes((prev) => {
          const next = { ...prev };
          for (const q of ev.data.quotes) next[q.symbol.toUpperCase()] = q;
          return next;
        });
        setQuotesAt(Date.now());
        onPushRef.current();
        return;
      }
      // Transient failures leave the stream running; an expired token ends it,
      // so drop out of live mode and re-check auth.
      showToast(ev.data.message, "error");
      if (isAuthErr(ev.data.message)) {
        setPolling(false);
        refreshAuth();
      }
    };

    let id: number | null = null;
    let stopped = false;
    api
      .quoteStream(streamSymbolsRef.current, channel)
      .then((sid) => {
        if (stopped) api.quoteStreamStop(sid).catch(() => {});
        else {
          id = sid;
          setStreamId(sid);
        }
      })
      .catch((e) => showToast(String(e), "error"));

    return () => {
      stopped = true;
      setStreamId(null);
      if (id != null) api.quoteStreamStop(id).catch(() => {});
    };
  }, [polling, status?.connected, showToast, refreshAuth]);

  // Symbol-set changes (a sync completing, a watchlist edit) are pushed into the
  // running stream rather than restarting it.
  useEffect(() => {
    if (streamId == null) return;
    api.quoteStreamSymbols(streamId, streamSymbols).catch(() => {});
  }, [streamId, streamSymbols]);

  // Add a new manual entry, or save edits to an existing manual/imported one.
  const submitEntry = useCallback(
    async (txn: Transaction) => {
      if (!selected) return;
      if (entryDialog?.mode === "edit") {
        const stats = await api.updateTransaction(selected, entryDialog.txn.transactionId, txn);
        setCache({ total: stats.count, earliestMs: stats.earliestMs, latestMs: stats.latestMs });
        showToast("Transaction updated.");
      } else {
        const stats = await api.importTransactions(selected, [txn]);
        setCache({ total: stats.count, earliestMs: stats.earliestMs, latestMs: stats.latestMs });
        showToast(stats.fetched > 0 ? "Added 1 transaction." : "That transaction is already in the cache.");
      }
      await loadCached(selected);
    },
    [selected, entryDialog, loadCached, showToast],
  );

  // Delete a manual/imported entry (used by the table's row delete and the
  // edit dialog's Delete button).
  const removeTransaction = useCallback(
    async (txn: Transaction) => {
      if (!selected) return;
      const stats = await api.deleteTransaction(selected, txn.transactionId);
      setCache({ total: stats.count, earliestMs: stats.earliestMs, latestMs: stats.latestMs });
      showToast("Transaction deleted.");
      await loadCached(selected);
    },
    [selected, loadCached, showToast],
  );

  if (splash || !status) {
    return (
      <SplashScreen
        visible={true}
        status={bootError ?? splashMsg ?? "Checking your E*TRADE secrets in Keylo…"}
        onRetry={bootError ? boot : undefined}
      />
    );
  }

  if (setup) {
    return (
      <KeyloSetupView
        report={setup}
        onRetry={boot}
        onEnterKeys={() => {
          // The key form lives on the connect screen.
          setStatus({ ...status, hasCredentials: false, connected: false });
          setSetup(null);
        }}
        onContinue={() => setSetup(null)}
      />
    );
  }

  if (!status.connected && status.signedOut && status.hasCredentials && !connectOpen && !connectError) {
    return (
      <SignedOutView
        onSignIn={async () => {
          signingIn.current = true;
          setSplash(true);
          try {
            setStatus(await autoConnect(status, true));
          } finally {
            setSplash(false);
            signingIn.current = false;
          }
        }}
        onOtherOptions={() => setConnectOpen(true)}
      />
    );
  }

  if (!status.connected) {
    return (
      <ConnectView
        onConnected={(s) => {
          setConnectError(null);
          setConnectOpen(false);
          setStatus(s);
        }}
        hasCredentials={status.hasCredentials}
        initialError={connectError}
      />
    );
  }

  const selectedAccount = accounts.find((a) => a.accountIdKey === selected);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <Logo size={28} />
        </div>
        <AccountPicker accounts={accounts} selected={selected} onSelect={setSelected} />
        <div className="topbar-spacer" />
        <button className="btn-icon" onClick={() => setSettingsOpen(true)} title="Settings">
          ⚙
        </button>
      </header>
      <UpdateBanner />

      <Toolbar
        startIso={startIso}
        endIso={endIso}
        onStartChange={setStartIso}
        onEndChange={setEndIso}
        onRefresh={() => {
          if (!selected) return;
          loadCached(selected);
          loadPortfolio(selected);
        }}
        onSync={() => selected && syncHistory(selected)}
        syncing={syncing}
        onExport={exportHistory}
        onImport={importCsv}
        onAdd={() => setEntryDialog({ mode: "add" })}
        onQuotes={() => {
          loadQuotes();
          if (view === "portfolio" && selected) loadPortfolio(selected);
        }}
        polling={polling}
        onTogglePoll={() => setPolling((p) => !p)}
        loading={loading}
      />

      <nav className="tabs">
        <button
          className={`tab ${view === "portfolio" ? "tab-on" : ""}`}
          onClick={() => setView("portfolio")}
        >
          Portfolio
        </button>
        <button className={`tab ${view === "pnl" ? "tab-on" : ""}`} onClick={() => setView("pnl")}>
          Gain / Loss by asset (FIFO realized)
        </button>
        <button
          className={`tab ${view === "transactions" ? "tab-on" : ""}`}
          onClick={() => setView("transactions")}
        >
          Transaction
        </button>
        <button className={`tab ${view === "charts" ? "tab-on" : ""}`} onClick={() => setView("charts")}>
          Charts
        </button>
        <button
          className={`tab ${view === "watchlist" ? "tab-on" : ""}`}
          onClick={() => setView("watchlist")}
          title="Symbols you're following — local to this app, priced with live quotes"
        >
          Watchlists
        </button>
      </nav>

      <main className="content">
        {view === "portfolio" ? (
          <PortfolioView positions={positions} balance={balance} />
        ) : view === "watchlist" ? (
          // Independent of the transaction cache, so it renders before the
          // transactions-loading gate below.
          <WatchlistView
            watchlists={watchlists}
            quotes={quotes}
            ownedSymbols={new Set(tradedSymbols.map((s) => s.toUpperCase()))}
            onCreate={(name) => mutateWatchlists(() => api.createWatchlist(name), `Created “${name}”.`)}
            onDelete={(name) => mutateWatchlists(() => api.deleteWatchlist(name), `Deleted “${name}”.`)}
            onAddSymbol={(name, symbol) =>
              mutateWatchlists(() => api.addWatchlistSymbol(name, symbol))
            }
            onRemoveSymbol={(name, symbol) =>
              mutateWatchlists(() => api.removeWatchlistSymbol(name, symbol))
            }
            onQuote={(symbols, silent) => fetchQuotes(symbols, silent)}
          />
        ) : loading && transactions.length === 0 ? (
          <div className="empty">Loading transactions for {selectedAccount?.accountName || "account"}…</div>
        ) : view === "pnl" ? (
          pnl.bySymbol.some((s) => s.sells > 0 || s.sharesHeld > 0) ? (
            <PnlSummary pnl={pnl} quotes={quotes} />
          ) : (
            <div className="empty">No buy/sell activity yet. Sync or Import to populate.</div>
          )
        ) : view === "transactions" ? (
          <TransactionsTable
            transactions={tableRows}
            totalInRange={inRange.length}
            filter={filter}
            onFilterChange={setFilter}
            realized={pnl.bySell}
            quotes={quotes}
            onEdit={(txn) => setEntryDialog({ mode: "edit", txn })}
            onDelete={removeTransaction}
          />
        ) : (
          <PriceChart transactions={inRange} quotes={quotes} />
        )}
      </main>

      <Footer
        connected={!!status.connected}
        environment={status.environment}
        accountName={selectedAccount?.accountName || selectedAccount?.accountType}
        view={view}
        watchedCount={watchedSymbols.length}
        positionsCount={positions.length}
        transactionsShown={tableRows.length}
        cacheTotal={cache.total}
        quotesCount={Object.keys(quotes).length}
        quotesAt={quotesAt}
        quoteIntervalSec={Math.round(quoteIntervalMs / 1000)}
        polling={polling}
        syncing={syncing}
        onToggleLive={() => setPolling((p) => !p)}
      />

      {settingsOpen && (
        <SettingsDialog
          status={status}
          cache={cache}
          onClose={() => setSettingsOpen(false)}
          onChanged={setStatus}
        />
      )}

      {entryDialog && (
        <ManualEntryDialog
          onClose={() => setEntryDialog(null)}
          onSubmit={submitEntry}
          initial={entryDialog.mode === "edit" ? entryDialog.txn : undefined}
          onDelete={
            entryDialog.mode === "edit" ? () => removeTransaction(entryDialog.txn) : undefined
          }
        />
      )}

      {toast && <Snackbar message={toast.msg} variant={toast.variant} onClose={() => setToast(null)} />}
    </div>
  );
}
