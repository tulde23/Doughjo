import { useEffect, useState } from "react";
import type { Environment, ViewMode } from "../types";

interface FooterProps {
  connected: boolean;
  environment: Environment;
  accountName?: string;
  view: ViewMode;
  /** Live holdings count (Portfolio tab). */
  positionsCount: number;
  /** Distinct symbols across all watchlists (Watchlists tab). */
  watchedCount: number;
  /** Rows currently visible in the Transactions table (after filtering). */
  transactionsShown: number;
  /** Total transactions in the local cache. */
  cacheTotal: number;
  /** Number of symbols with a fetched quote. */
  quotesCount: number;
  /** Unix ms the most recent quote batch landed; null before the first one. */
  quotesAt: number | null;
  /** Seconds between backend quote pushes, for the tooltip. */
  quoteIntervalSec: number;
  /** Whether the backend live-quote stream is running (pushes every 15s). */
  polling: boolean;
  /** A history sync is in progress. */
  syncing: boolean;
  /** Toggle live streaming (clicking the streaming pill). */
  onToggleLive: () => void;
}

/**
 * Global status bar pinned to the bottom of the app (modeled on go-logviewer's
 * footer). Left side reports the current data context; right side carries live
 * indicators — most notably whether real-time quote streaming is enabled.
 */
export function Footer({
  connected,
  environment,
  accountName,
  view,
  positionsCount,
  watchedCount,
  transactionsShown,
  cacheTotal,
  quotesCount,
  quotesAt,
  quoteIntervalSec,
  polling,
  syncing,
  onToggleLive,
}: FooterProps) {
  // Brief highlight each time a batch lands. Distinct from the ambient dot pulse,
  // which only means "streaming is on" — this fires when data actually arrives.
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    if (!quotesAt) return;
    setFresh(true);
    const t = window.setTimeout(() => setFresh(false), 900);
    return () => window.clearTimeout(t);
  }, [quotesAt]);

  const clock = (ms: number) =>
    new Date(ms).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });

  const contextLabel = (() => {
    if (syncing) return "Syncing history…";
    if (view === "portfolio") return `${positionsCount} holding${positionsCount === 1 ? "" : "s"}`;
    if (view === "watchlist") return `${watchedCount} symbol${watchedCount === 1 ? "" : "s"} watched`;
    if (view === "transactions") return `${transactionsShown} of ${cacheTotal} transactions`;
    return `${cacheTotal} transaction${cacheTotal === 1 ? "" : "s"} cached`;
  })();

  return (
    <footer className="footer">
      <div className="footer-group">
        <span className={`footer-pill ${connected ? "footer-conn-on" : "footer-conn-off"}`}>
          <span className="footer-dot" /> {connected ? "Connected" : "Disconnected"}
        </span>
        {accountName && (
          <>
            <span className="footer-sep">·</span>
            <span>{accountName}</span>
          </>
        )}
        <span className="footer-sep">·</span>
        <span>{contextLabel}</span>
      </div>

      <div className="footer-group">
        <button
          type="button"
          className={`footer-pill footer-pill-btn ${polling ? "footer-live-on" : "footer-live-off"} ${
            fresh ? "footer-quotes-fresh" : ""
          }`}
          onClick={onToggleLive}
          title={
            (polling
              ? `Real-time quote streaming is ON — the backend pushes fresh quotes every ${quoteIntervalSec}s. Click to stop.`
              : `Real-time quote streaming is OFF. Click to stream live quotes every ${quoteIntervalSec}s.`) +
            (quotesAt ? `\nLast update ${clock(quotesAt)} · ${quotesCount} symbols priced.` : "")
          }
        >
          <span className="footer-dot" />
          {/* The timestamp is itself the freshness cue: it ticks on every push. */}
          {polling
            ? quotesAt
              ? `Live quotes · ${clock(quotesAt)}`
              : "Live quotes · streaming"
            : quotesCount > 0
              ? `Live quotes · paused${quotesAt ? ` ${clock(quotesAt)}` : ""}`
              : "Live quotes · off"}
        </button>
        {environment !== "production" && (
          <span
            className="footer-pill footer-env-sandbox"
            title="Connected to the E*TRADE sandbox API (test data, not your real account)."
          >
            Sandbox
          </span>
        )}
      </div>
    </footer>
  );
}
