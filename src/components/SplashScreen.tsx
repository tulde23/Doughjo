import { LogoMark } from "./Logo";

interface Props {
  visible: boolean;
  status?: string | null;
  /** When set, a Retry button is shown (used after a startup error). */
  onRetry?: () => void;
}

/** Fullscreen splash overlay shown during initial auth-status check. */
export function SplashScreen({ visible, status, onRetry }: Props) {
  return (
    <div className={`splash ${visible ? "" : "splash-hidden"}`} aria-hidden={!visible}>
      <div className="splash-content">
        <div className="splash-title">
          <LogoMark size={112} title="Doughjo" />
        </div>
        <div className="splash-title">
          <span className="logo-word" style={{ fontSize: 36 }}>doughjo</span>
        </div>
        <div className="splash-subtitle">{status ?? "Initializing…"}</div>
        {onRetry ? (
          <button className="btn-primary" style={{ marginTop: 16 }} onClick={onRetry}>
            Retry
          </button>
        ) : (
          <div className="splash-spinner">
            <div className="splash-bar" />
          </div>
        )}
      </div>
    </div>
  );
}
