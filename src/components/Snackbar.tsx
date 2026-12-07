interface Props {
  message: string;
  variant: "info" | "error";
  onClose: () => void;
}

/** Transient bottom-center toast. Auto-dismiss is handled by the caller. */
export function Snackbar({ message, variant, onClose }: Props) {
  return (
    <div className={`snackbar snackbar-${variant}`} role="status">
      <span className="snackbar-msg">{message}</span>
      <button className="snackbar-close" onClick={onClose} title="Dismiss">
        ✕
      </button>
    </div>
  );
}
