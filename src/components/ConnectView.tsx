import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-shell";
import { api } from "../api";
import { Logo } from "./Logo";
import type { AuthStatus } from "../types";

interface Props {
  onConnected: (status: AuthStatus) => void;
  /** True when consumer key/secret are already saved — skip re-entering them. */
  hasCredentials: boolean;
  /** Why the automatic sign-in (on the splash) failed, if it did. */
  initialError?: string | null;
}

type Step = "credentials" | "verify";

/**
 * The OAuth 1.0a connect flow (production). The user enters their consumer
 * key/secret. By default the rest is hands-free: the E*TRADE login comes from
 * Keylo, a hidden window signs in and approves, and the verification code is
 * captured automatically (the window only appears if E*TRADE needs the user).
 * The manual path opens the authorize page in the browser and takes a pasted
 * verification code.
 */
export function ConnectView({ onConnected, hasCredentials, initialError }: Props) {
  const [consumerKey, setConsumerKey] = useState("");
  const [consumerSecret, setConsumerSecret] = useState("");
  const [verifier, setVerifier] = useState("");
  const [step, setStep] = useState<Step>("credentials");
  const [authorizeUrl, setAuthorizeUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(
    initialError ? `Automatic sign-in didn't work: ${initialError}` : null,
  );
  // When keys are already saved, show one-click reconnect; let the user opt to
  // replace the keys if needed.
  const [editKeys, setEditKeys] = useState(false);
  // Hands-free sign-in: progress line and the Keylo secret holding the login.
  const [progress, setProgress] = useState<string | null>(null);
  const [keyloLogin, setKeyloLogin] = useState("");
  const [editKeylo, setEditKeylo] = useState(false);

  useEffect(() => {
    api.getKeyloLogin().then(setKeyloLogin).catch(() => {});
    const un = listen<string>("auto-auth-status", (e) => setProgress(e.payload));
    return () => {
      un.then((f) => f());
    };
  }, []);

  async function saveKeyloLogin() {
    try {
      setKeyloLogin(await api.setKeyloLogin(keyloLogin));
      setEditKeylo(false);
    } catch (e) {
      setError(String(e));
    }
  }

  // Hands-free authorization. When `saveFirst`, persist the entered keys first.
  async function autoAuth(saveFirst: boolean) {
    setError(null);
    if (saveFirst && (!consumerKey.trim() || !consumerSecret.trim())) {
      setError("Enter both your consumer key and consumer secret.");
      return;
    }
    setBusy(true);
    setProgress("Starting…");
    try {
      if (saveFirst) {
        await api.saveCredentials(consumerKey.trim(), consumerSecret.trim());
        setEditKeys(false);
      }
      onConnected(await api.autoAuthorize());
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  const keyloLine = (
    <div className="connect-link" style={{ marginTop: 10 }}>
      {editKeylo ? (
        <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
          Keylo login:{" "}
          <input
            type="text"
            autoComplete="off"
            value={keyloLogin}
            onChange={(e) => setKeyloLogin(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && saveKeyloLogin()}
            autoFocus
          />
          <a href="#" onClick={(e) => { e.preventDefault(); saveKeyloLogin(); }}>Save</a>
        </span>
      ) : (
        <>
          Signs in with Keylo login <code>{keyloLogin || "…"}</code> ·{" "}
          <a href="#" onClick={(e) => { e.preventDefault(); setEditKeylo(true); }}>change</a>
          {" · "}
          <a href="#" onClick={(e) => { e.preventDefault(); if (!busy) startAuth(editKeys || !hasCredentials); }}>
            sign in manually
          </a>
        </>
      )}
    </div>
  );

  // Kick off the browser authorization step. When `saveFirst`, persist the
  // entered keys; otherwise reuse the keys already stored in the keychain.
  async function startAuth(saveFirst: boolean) {
    setError(null);
    if (saveFirst && (!consumerKey.trim() || !consumerSecret.trim())) {
      setError("Enter both your consumer key and consumer secret.");
      return;
    }
    setBusy(true);
    try {
      if (saveFirst) {
        await api.saveCredentials(consumerKey.trim(), consumerSecret.trim());
      }
      const url = await api.startAuthorization();
      setAuthorizeUrl(url);
      setStep("verify");
      await open(url).catch(() => {
        /* if the browser doesn't auto-open, the user can click the link */
      });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function finishAuthorization() {
    setError(null);
    if (!verifier.trim()) {
      setError("Paste the verification code from E*TRADE.");
      return;
    }
    setBusy(true);
    try {
      const next = await api.completeAuthorization(verifier.trim());
      onConnected(next);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="connect">
      <div className="connect-card">
        <div className="connect-wordmark"><Logo size={30} /></div>
        <h1 className="connect-title">Connect your account</h1>

        {step === "credentials" && hasCredentials && !editKeys && (
          <>
            <p className="connect-help">
              Your E*TRADE API keys are in Keylo. E*TRADE access tokens expire
              at midnight ET; Reconnect signs in again in the background using your
              login from Keylo, and only shows E*TRADE's page if it needs you.
            </p>
            <button className="btn-primary" onClick={() => autoAuth(false)} disabled={busy}>
              {busy ? "Connecting…" : "Reconnect"}
            </button>
            {keyloLine}
            <p className="connect-link" style={{ marginTop: 10 }}>
              <a href="#" onClick={(e) => { e.preventDefault(); setEditKeys(true); }}>
                Use different API keys
              </a>
            </p>
          </>
        )}

        {step === "credentials" && (!hasCredentials || editKeys) && (
          <>
            <p className="connect-help">
              Enter your E*TRADE API consumer key and secret. Production keys require an
              approved E*TRADE API agreement. They're saved in Keylo (ETrade/etrade-api-key), not on disk.
            </p>
            <label className="field">
              <span>Consumer Key</span>
              <input
                type="text"
                autoComplete="off"
                value={consumerKey}
                onChange={(e) => setConsumerKey(e.target.value)}
                placeholder="32-character key from E*TRADE"
              />
            </label>
            <label className="field">
              <span>Consumer Secret</span>
              <input
                type="password"
                autoComplete="off"
                value={consumerSecret}
                onChange={(e) => setConsumerSecret(e.target.value)}
                placeholder="your consumer secret"
              />
            </label>
            <div className="connect-actions">
              {hasCredentials && (
                <button className="btn-ghost" onClick={() => setEditKeys(false)} disabled={busy}>
                  Cancel
                </button>
              )}
              <button className="btn-ghost" onClick={() => startAuth(true)} disabled={busy}>
                Connect manually
              </button>
              <button className="btn-primary" onClick={() => autoAuth(true)} disabled={busy}>
                {busy ? "Connecting…" : "Connect"}
              </button>
            </div>
            {keyloLine}
          </>
        )}

        {step === "verify" && (
          <>
            <p className="connect-help">
              A browser window opened to E*TRADE's authorization page. Log in, approve
              access, then copy the <strong>verification code</strong> shown and paste it
              below.
            </p>
            <p className="connect-link">
              Didn't open?{" "}
              <a href="#" onClick={(e) => { e.preventDefault(); open(authorizeUrl); }}>
                Open the authorization page
              </a>
            </p>
            <label className="field">
              <span>Verification Code</span>
              <input
                type="text"
                autoComplete="off"
                value={verifier}
                onChange={(e) => setVerifier(e.target.value)}
                placeholder="e.g. WXYZ1"
                onKeyDown={(e) => e.key === "Enter" && finishAuthorization()}
                autoFocus
              />
            </label>
            <div className="connect-actions">
              <button className="btn-ghost" onClick={() => setStep("credentials")} disabled={busy}>
                Back
              </button>
              <button className="btn-primary" onClick={finishAuthorization} disabled={busy}>
                {busy ? "Verifying…" : "Finish"}
              </button>
            </div>
          </>
        )}

        {busy && progress && <p className="connect-help">{progress}</p>}
        {error && <div className="connect-error">{error}</div>}
      </div>
    </div>
  );
}
