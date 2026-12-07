import type { SetupItem, SetupReport } from "../types";
import { Logo } from "./Logo";

interface Props {
  report: SetupReport;
  /** Run the check again (after fixing the entries in Keylo). */
  onRetry: () => void;
  /** Go to the screen where the consumer key and secret are entered. */
  onEnterKeys: () => void;
  /** Open the app anyway (offered when the API keys are fine). */
  onContinue: () => void;
}

const WHAT: Record<SetupItem["kind"], string> = {
  api: "E*TRADE API keys",
  login: "E*TRADE login",
  otp: "Authenticator (security code)",
};

const STATE_LABEL: Record<SetupItem["state"], string> = {
  ok: "OK",
  missing: "Missing",
  incomplete: "Empty field",
  unavailable: "Not allowed",
  warning: "Not set up",
  unchecked: "Checked at sign-in",
};

/** What to do about one problem, in plain words. */
function advice(item: SetupItem): string | null {
  switch (item.state) {
    case "missing":
      return item.kind === "api"
        ? "Enter the keys below and Doughjo creates the entry, or add it in Keylo (type API key: key ID = consumer key, secret = consumer secret)."
        : "Add a login entry with this name in Keylo (username and password), or point Doughjo at another entry from the sign-in screen.";
    case "incomplete":
      return "Fill in the empty field in Keylo, then retry.";
    case "unavailable":
      return "Keylo didn't hand it to Doughjo: access may be revoked, the Windows Hello prompt declined, or Keylo isn't running. Allow Doughjo in Keylo, then retry.";
    case "warning":
      return "Add the authenticator's setup key to this entry in Keylo so the code can be filled in for you.";
    default:
      return null;
  }
}

/**
 * Shown at startup when a Keylo entry Doughjo needs is missing, empty or
 * refused, instead of failing later with an unclear error.
 */
export function KeyloSetupView({ report, onRetry, onEnterKeys, onContinue }: Props) {
  const api = report.items.find((i) => i.kind === "api");
  const apiBad = api && api.state !== "ok";
  const canEnterKeys = api && (api.state === "missing" || api.state === "incomplete");
  return (
    <div className="connect">
      <div className="connect-card setup-card">
        <div className="connect-wordmark"><Logo size={30} /></div>
        <h1 className="connect-title">Keylo setup needed</h1>
        <p className="connect-help">
          Doughjo keeps its E*TRADE secrets in Keylo. Some of them couldn't be read:
        </p>
        <ul className="setup-list">
          {report.items.map((item) => {
            const tip = advice(item);
            return (
              <li key={item.kind} className={`setup-item setup-${item.state}`}>
                <div className="setup-row">
                  <span className="setup-what">{WHAT[item.kind]}</span>
                  <span className="setup-state">{STATE_LABEL[item.state]}</span>
                </div>
                <div className="setup-secret"><code>{item.secret}</code></div>
                {item.state !== "ok" && item.message && <div className="setup-msg">{item.message}</div>}
                {tip && <div className="setup-tip">{tip}</div>}
              </li>
            );
          })}
        </ul>
        <div className="setup-actions">
          <button className="btn-primary" onClick={onRetry}>Retry</button>
          {canEnterKeys && (
            <button className="btn-ghost" onClick={onEnterKeys}>Enter API keys</button>
          )}
          {!apiBad && (
            <button className="btn-ghost" onClick={onContinue}>Continue anyway</button>
          )}
        </div>
      </div>
    </div>
  );
}
