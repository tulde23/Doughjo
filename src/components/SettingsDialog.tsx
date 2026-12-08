import { useEffect, useState } from "react";
import { getTauriVersion, getVersion } from "@tauri-apps/api/app";
import { open } from "@tauri-apps/plugin-shell";
import { api } from "../api";
import { checkForUpdate, installAndRestart, type Update } from "../updates";
import type { AuthStatus, SetupItem } from "../types";
import { Logo } from "./Logo";

interface Props {
  status: AuthStatus;
  cache: { total: number; earliestMs: number | null; latestMs: number | null };
  onClose: () => void;
  onChanged: (status: AuthStatus) => void;
}

type Tab = "account" | "keylo" | "updates" | "data" | "about";

const TABS: { id: Tab; label: string }[] = [
  { id: "account", label: "Account" },
  { id: "keylo", label: "Keylo" },
  { id: "updates", label: "Updates" },
  { id: "data", label: "Data" },
  { id: "about", label: "About" },
];

const REPO_URL = "https://github.com/tulde23/Doughjo";

function fmtMonthYear(ms: number): string {
  return new Date(ms).toLocaleDateString([], { year: "numeric", month: "short" });
}

/** Time left until midnight US Eastern, when E*TRADE access tokens expire. */
function untilEasternMidnight(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(now);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const left = 24 * 3600 - (n("hour") * 3600 + n("minute") * 60 + n("second"));
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function link(url: string) {
  return (e: React.MouseEvent) => {
    e.preventDefault();
    open(url).catch(() => {});
  };
}

export function SettingsDialog({ status, cache, onClose, onChanged }: Props) {
  const [tab, setTab] = useState<Tab>("account");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal settings" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Settings</h2>
          <button className="btn-icon" onClick={onClose} title="Close">
            ✕
          </button>
        </div>
        <div className="settings-body">
          <nav className="settings-nav" role="tablist">
            {TABS.map((t) => (
              <button
                key={t.id}
                role="tab"
                aria-selected={tab === t.id}
                className={`settings-tab ${tab === t.id ? "active" : ""}`}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </nav>
          <div className="settings-pane">
            {tab === "account" && <AccountPane status={status} onChanged={onChanged} />}
            {tab === "keylo" && <KeyloPane />}
            {tab === "updates" && <UpdatesPane />}
            {tab === "data" && <DataPane cache={cache} />}
            {tab === "about" && <AboutPane />}
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Account ────────────────────────────────────────────────────────────────

function AccountPane({ status, onChanged }: { status: AuthStatus; onChanged: (s: AuthStatus) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [left, setLeft] = useState(() => untilEasternMidnight());
  useEffect(() => {
    const t = window.setInterval(() => setLeft(untilEasternMidnight()), 30_000);
    return () => window.clearInterval(t);
  }, []);

  async function signOut() {
    setError(null);
    try {
      onChanged(await api.disconnect());
    } catch (e) {
      setError(String(e));
    }
  }

  return (
    <>
      <div className="modal-label">E*TRADE</div>
      <div className="conn-status">
        <span className={`dot ${status.connected ? "dot-on" : "dot-off"}`} />
        {status.connected ? "Signed in" : "Signed out"}
      </div>
      {status.connected && (
        <p className="modal-hint">
          The session ends at midnight US Eastern (in {left}). Doughjo signs you back in
          automatically.
        </p>
      )}
      <p className="modal-hint">
        Signing out clears the stored session. Doughjo won't sign in on its own again, even after
        a restart, until you click Sign in.
      </p>
      <button className="btn-danger" onClick={signOut} disabled={!status.connected}>
        Sign out
      </button>
      {error && <div className="connect-error">{error}</div>}
    </>
  );
}

// ── Keylo ──────────────────────────────────────────────────────────────────

const ITEM_LABEL: Record<SetupItem["kind"], string> = {
  api: "API keys",
  login: "Login",
  otp: "Authenticator",
};
const STATE_LABEL: Record<SetupItem["state"], string> = {
  ok: "OK",
  missing: "Missing",
  incomplete: "Empty field",
  unavailable: "Not allowed",
  warning: "Not set up",
  unchecked: "Checked at sign-in",
};

function KeyloPane() {
  const [apiName, setApiName] = useState("");
  const [login, setLogin] = useState("");
  const [savedLogin, setSavedLogin] = useState("");
  const [items, setItems] = useState<SetupItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.getKeyloApi().then(setApiName).catch(() => {});
    api
      .getKeyloLogin()
      .then((n) => {
        setLogin(n);
        setSavedLogin(n);
      })
      .catch(() => {});
  }, []);

  async function saveLogin() {
    setError(null);
    try {
      const n = await api.setKeyloLogin(login);
      setLogin(n);
      setSavedLogin(n);
      setItems(null);
    } catch (e) {
      setError(String(e));
    }
  }

  async function runCheck() {
    setBusy(true);
    setError(null);
    try {
      setItems((await api.checkKeyloSetup()).items);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="modal-label">Entries</div>
      <p className="modal-hint" style={{ marginTop: 0 }}>
        Doughjo keeps its E*TRADE secrets in Keylo, never on disk.
      </p>
      <div className="settings-field">
        <span className="settings-field-label">API keys</span>
        <code>{apiName || "…"}</code>
      </div>
      <div className="settings-field">
        <span className="settings-field-label">Login</span>
        <input
          type="text"
          autoComplete="off"
          spellCheck={false}
          value={login}
          onChange={(e) => setLogin(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && login !== savedLogin && saveLogin()}
        />
        <button className="btn-ghost btn-sm" onClick={saveLogin} disabled={login === savedLogin}>
          Save
        </button>
      </div>

      <div className="modal-label" style={{ marginTop: 16 }}>Check</div>
      <button className="btn-ghost" onClick={runCheck} disabled={busy}>
        {busy ? "Checking…" : "Check Keylo entries"}
      </button>
      {items && (
        <ul className="setup-list">
          {items.map((i) => (
            <li key={i.kind} className={`setup-item setup-${i.state}`}>
              <div className="setup-row">
                <span className="setup-what">{ITEM_LABEL[i.kind]}</span>
                <span className="setup-state">{STATE_LABEL[i.state]}</span>
              </div>
              {i.state !== "ok" && i.message && <div className="setup-msg">{i.message}</div>}
            </li>
          ))}
        </ul>
      )}
      {error && <div className="connect-error">{error}</div>}
    </>
  );
}

// ── Updates ────────────────────────────────────────────────────────────────

type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "current"; at: Date }
  | { kind: "available"; update: Update }
  | { kind: "installing"; update: Update }
  | { kind: "error"; message: string };

function UpdatesPane() {
  const [version, setVersion] = useState("");
  const [state, setState] = useState<UpdateState>({ kind: "idle" });

  useEffect(() => {
    getVersion().then(setVersion).catch(() => {});
  }, []);

  async function runCheck() {
    setState({ kind: "checking" });
    try {
      const u = await checkForUpdate();
      setState(u ? { kind: "available", update: u } : { kind: "current", at: new Date() });
    } catch (e) {
      setState({ kind: "error", message: String(e) });
    }
  }

  async function install(update: Update) {
    setState({ kind: "installing", update });
    try {
      await installAndRestart(update);
    } catch (e) {
      setState({ kind: "error", message: String(e) });
    }
  }

  return (
    <>
      <div className="modal-label">Version</div>
      <div className="settings-version">Doughjo {version || "…"}</div>
      <p className="modal-hint">
        Doughjo checks for a new version at startup and every 6 hours, and offers it in a banner.
        Updates are signed and installed from the project's GitHub releases.
      </p>
      <div className="settings-actions">
        <button
          className="btn-primary"
          onClick={runCheck}
          disabled={state.kind === "checking" || state.kind === "installing"}
        >
          {state.kind === "checking" ? "Checking…" : "Check for updates"}
        </button>
        <a href="#" className="settings-link" onClick={link(`${REPO_URL}/releases`)}>
          Release history
        </a>
      </div>

      {state.kind === "current" && (
        <div className="settings-note settings-note-ok">
          You're on the latest version (checked {state.at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}).
        </div>
      )}
      {(state.kind === "available" || state.kind === "installing") && (
        <div className="settings-note settings-note-new">
          <div>
            Doughjo <strong>{state.update.version}</strong> is available.
          </div>
          {state.update.body && <div className="settings-notes-body">{state.update.body}</div>}
          <button
            className="btn-primary"
            style={{ marginTop: 10 }}
            onClick={() => install(state.update)}
            disabled={state.kind === "installing"}
          >
            {state.kind === "installing" ? "Installing…" : "Install and restart"}
          </button>
        </div>
      )}
      {state.kind === "error" && (
        <div className="connect-error">Couldn't check for updates: {state.message}</div>
      )}
    </>
  );
}

// ── Data ───────────────────────────────────────────────────────────────────

function DataPane({ cache }: { cache: Props["cache"] }) {
  return (
    <>
      <div className="modal-label">Local cache</div>
      <div className="conn-status">
        {cache.total.toLocaleString()} transactions cached
        {cache.earliestMs && cache.latestMs
          ? ` · ${fmtMonthYear(cache.earliestMs)}–${fmtMonthYear(cache.latestMs)}`
          : ""}
      </div>
      <p className="modal-hint">
        Transactions are stored on this PC and build up beyond E*TRADE's rolling API window. Use
        Sync to refresh, or Import to backfill older history.
      </p>
    </>
  );
}

// ── About ──────────────────────────────────────────────────────────────────

function AboutPane() {
  const [version, setVersion] = useState("");
  const [tauri, setTauri] = useState("");
  const [dataDir, setDataDir] = useState("");

  useEffect(() => {
    getVersion().then(setVersion).catch(() => {});
    getTauriVersion().then(setTauri).catch(() => {});
    api.getDataDir().then(setDataDir).catch(() => {});
  }, []);

  return (
    <div className="settings-about">
      <Logo size={40} wordSize={26} />
      <p className="settings-about-tag">Your E*TRADE trades, charted.</p>
      <dl className="settings-about-facts">
        <dt>Version</dt>
        <dd>{version || "…"}</dd>
        <dt>Built with</dt>
        <dd>Tauri {tauri || "…"} · React</dd>
        <dt>Data folder</dt>
        <dd>
          <code>{dataDir || "…"}</code>
        </dd>
        <dt>Secrets</dt>
        <dd>Kept in Keylo</dd>
      </dl>
      <div className="settings-actions">
        <a href="#" className="settings-link" onClick={link(REPO_URL)}>
          GitHub
        </a>
        <a href="#" className="settings-link" onClick={link(`${REPO_URL}/releases`)}>
          Release notes
        </a>
      </div>
      <p className="modal-hint">Doughjo isn't affiliated with E*TRADE or Morgan Stanley.</p>
    </div>
  );
}
