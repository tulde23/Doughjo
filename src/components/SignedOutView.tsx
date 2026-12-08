import { Logo } from "./Logo";

interface Props {
  /** Sign in hands-free (Keylo login, on the splash). */
  onSignIn: () => void;
  /** Open the full connect screen (manual sign-in, change keys or login). */
  onOtherOptions: () => void;
}

/**
 * Shown after the user logs out (Settings → Disconnect), also after a restart,
 * until they sign in again: Doughjo never signs back in on its own from here.
 */
export function SignedOutView({ onSignIn, onOtherOptions }: Props) {
  return (
    <div className="connect">
      <div className="connect-card signed-out-card">
        <div className="connect-wordmark"><Logo size={30} /></div>
        <h1 className="connect-title">You're signed out</h1>
        <p className="connect-help">
          You logged out of E*TRADE. Doughjo won't sign you back in until you ask it to.
        </p>
        <button className="btn-primary signed-out-btn" onClick={onSignIn} autoFocus>
          Sign in
        </button>
        <div className="connect-link" style={{ marginTop: 12 }}>
          <a href="#" onClick={(e) => { e.preventDefault(); onOtherOptions(); }}>
            Other sign-in options
          </a>
        </div>
      </div>
    </div>
  );
}
