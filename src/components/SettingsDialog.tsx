import { api } from "../api";
import type { AuthStatus } from "../types";

interface Props {
  status: AuthStatus;
  cache: { total: number; earliestMs: number | null; latestMs: number | null };
  onClose: () => void;
  onChanged: (status: AuthStatus) => void;
}

function fmtMonthYear(ms: number): string {
  return new Date(ms).toLocaleDateString([], { year: "numeric", month: "short" });
}

export function SettingsDialog({ status, cache, onClose, onChanged }: Props) {
  async function disconnect() {
    try {
      const next = await api.disconnect();
      onChanged(next);
    } catch {
      /* surfaced by the main view on next action */
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Settings</h2>
          <button className="btn-icon" onClick={onClose} title="Close">
            ✕
          </button>
        </div>

        <div className="modal-section">
          <div className="modal-label">Local cache</div>
          <div className="conn-status">
            💾 {cache.total.toLocaleString()} transactions cached
            {cache.earliestMs && cache.latestMs
              ? ` · ${fmtMonthYear(cache.earliestMs)}–${fmtMonthYear(cache.latestMs)}`
              : ""}
          </div>
          <p className="modal-hint">
            Transactions are stored locally and accumulate beyond E*TRADE's rolling API
            window. Use Sync to refresh, or Import to backfill older history.
          </p>
        </div>

        <div className="modal-section">
          <div className="modal-label">Connection</div>
          <div className="conn-status">
            <span className={`dot ${status.connected ? "dot-on" : "dot-off"}`} />
            {status.connected ? "Connected" : "Not connected"}
          </div>
          <p className="modal-hint">
            E*TRADE access tokens expire at midnight US Eastern. Disconnecting clears the
            stored token and returns you to the connect screen.
          </p>
          <button className="btn-danger" onClick={disconnect} disabled={!status.connected}>
            Disconnect
          </button>
        </div>
      </div>
    </div>
  );
}
