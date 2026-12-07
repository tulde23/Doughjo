import { useEffect, useState } from "react";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

/**
 * Checks GitHub's latest release (latest.json, signature-verified against the
 * public key in tauri.conf.json) once at startup and every 6 hours. When a
 * newer version is out, offers to install it: the installer runs passively and
 * the app restarts (through Keylo again, see keylo::relaunch_through_keylo).
 * Silent when offline or when there's nothing new.
 */
export function UpdateBanner() {
  const [update, setUpdate] = useState<Update | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let alive = true;
    const run = () =>
      check()
        .then((u) => alive && u && setUpdate(u))
        .catch(() => {});
    run();
    const t = window.setInterval(run, 6 * 60 * 60 * 1000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, []);

  if (!update || dismissed) return null;

  async function install() {
    if (!update) return;
    setBusy(true);
    setError(null);
    try {
      await update.downloadAndInstall();
      await relaunch();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }

  return (
    <div className="update-banner" role="status">
      <span>
        Doughjo <strong>{update.version}</strong> is available
        {update.currentVersion ? ` (you have ${update.currentVersion})` : ""}.
      </span>
      {error && <span className="update-error">{error}</span>}
      <button className="btn-primary" onClick={install} disabled={busy}>
        {busy ? "Installing…" : "Install and restart"}
      </button>
      <button className="btn-ghost" onClick={() => setDismissed(true)} disabled={busy}>
        Later
      </button>
    </div>
  );
}
