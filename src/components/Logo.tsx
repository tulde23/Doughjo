/**
 * The Doughjo mark: a gold coin tied with a black belt, a white $ on the
 * buckle. Below ~40px the buckle and $ are dropped (they'd be mush), leaving
 * coin, belt and tails. Kept in step with src-tauri/icons/doughjo.svg.
 */
export function LogoMark({ size = 28, title }: { size?: number; title?: string }) {
  const detailed = size >= 40;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <circle cx="32" cy="32" r="28" fill="var(--accent)" />
      <path d="M4.45 27 H59.55 A28 28 0 0 1 59.55 37 H4.45 A28 28 0 0 1 4.45 27 Z" fill="#0E0F12" />
      <path d="M29 38 L23 52" stroke="#0E0F12" strokeWidth={detailed ? 4.5 : 5.5} strokeLinecap="round" />
      <path d="M35 38 L41 52" stroke="#0E0F12" strokeWidth={detailed ? 4.5 : 5.5} strokeLinecap="round" />
      {detailed && (
        <>
          <rect x="25.5" y="23.5" width="13" height="17" rx="2.5" fill="#0E0F12" stroke="var(--accent)" strokeWidth="1.6" />
          <path d="M32 25.6 V38.4" stroke="#FFFFFF" strokeWidth="1.5" strokeLinecap="round" />
          <path
            d="M35 28.8 C34.4 27.6 33.3 27.1 32 27.1 C30.2 27.1 29 28.1 29 29.5 C29 31.1 30.5 31.6 32 32 C33.6 32.4 35 33 35 34.6 C35 36 33.8 36.9 32 36.9 C30.6 36.9 29.4 36.3 28.8 35.2"
            stroke="#FFFFFF"
            strokeWidth="1.7"
            strokeLinecap="round"
            fill="none"
          />
        </>
      )}
    </svg>
  );
}

/** Mark + lowercase wordmark. */
export function Logo({ size = 28, wordSize }: { size?: number; wordSize?: number }) {
  return (
    <span className="logo">
      <LogoMark size={size} />
      <span className="logo-word" style={{ fontSize: wordSize ?? Math.round(size * 0.72) }}>
        doughjo
      </span>
    </span>
  );
}
