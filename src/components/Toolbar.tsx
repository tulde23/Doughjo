import { RANGES, activeRangeDays, isoDaysAgo } from "../ranges";

interface Props {
  startIso: string;
  endIso: string;
  onStartChange: (iso: string) => void;
  onEndChange: (iso: string) => void;
  onRefresh: () => void;
  onSync: () => void;
  syncing: boolean;
  onExport: () => void;
  onImport: () => void;
  onAdd: () => void;
  onQuotes: () => void;
  polling: boolean;
  onTogglePoll: () => void;
  loading: boolean;
}

export function Toolbar({
  startIso,
  endIso,
  onStartChange,
  onEndChange,
  onRefresh,
  onSync,
  syncing,
  onExport,
  onImport,
  onAdd,
  onQuotes,
  polling,
  onTogglePoll,
  loading,
}: Props) {
  // Which chip is highlighted is derived from the dates rather than tracked
  // separately, so typing in either date field clears the highlight and no stale
  // "selected" state can survive.
  const today = isoDaysAgo(0);
  const activeDays = activeRangeDays(startIso, endIso);

  return (
    <div className="toolbar">
      <div className="toolbar-group">
        <span className="toolbar-label">From</span>
        <input type="date" value={startIso} max={endIso} onChange={(e) => onStartChange(e.target.value)} />
        <span className="toolbar-label">to</span>
        <input type="date" value={endIso} min={startIso} onChange={(e) => onEndChange(e.target.value)} />
        <div className="seg seg-sm">
          {RANGES.map((r) => {
            const on = activeDays === r.days;
            return (
              <button
                key={r.days}
                className={on ? "seg-on" : undefined}
                aria-pressed={on}
                onClick={() => {
                  onStartChange(isoDaysAgo(r.days));
                  onEndChange(today);
                }}
                title={on ? `Showing the last ${r.label}` : `Last ${r.label}`}
              >
                {r.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="toolbar-spacer" />

      <div className="icon-toolbar" role="toolbar" aria-label="Actions">
        <button
          className="btn-icon"
          onClick={onRefresh}
          disabled={loading}
          title="Refresh — reload from cache"
        >
          {loading ? "…" : "↻"}
        </button>
        <span className="toolbar-divider" />
        <button
          className="btn-icon"
          onClick={onSync}
          disabled={syncing}
          title="Sync — download E*TRADE's full 3-year history into the local cache"
        >
          {syncing ? "…" : "⬇"}
        </button>
        <button
          className="btn-icon"
          onClick={onQuotes}
          title="Quotes — fetch live quotes for all traded symbols (unrealized G/L)"
        >
          $
        </button>
        <button
          className={`btn-icon ${polling ? "live-on" : ""}`}
          onClick={onTogglePoll}
          title="Live — stream live quotes, pushed from the backend every 15 seconds"
        >
          {polling ? "◉" : "○"}
        </button>
        <span className="toolbar-divider" />
        <button className="btn-icon" onClick={onAdd} title="Add — add a single transaction manually">
          ＋
        </button>
        <button
          className="btn-icon"
          onClick={onImport}
          title="Import — import an E*TRADE transactions CSV export to backfill older history"
        >
          ⤒
        </button>
        <button
          className="btn-icon"
          onClick={onExport}
          title="Export — export all cached transaction history to a CSV file"
        >
          ⤓
        </button>
      </div>
    </div>
  );
}
