// Persistence for UI state that should survive an app restart — which tab was
// open, which sub-view was selected. Deliberately localStorage rather than the
// SQLite settings table: reads are synchronous, so the restored tab is correct on
// the first paint instead of flashing the default while a command round-trips.
// Nothing here is app data; losing it is harmless.

// Kept from before the rename to Doughjo, so saved UI settings carry over.
const PREFIX = "etrade-viewer:";

/**
 * Read a stored choice, validated against the values the current build accepts.
 * A value written by an older build (a tab since renamed or removed) falls back
 * to the default rather than wedging the UI on a view that no longer exists.
 */
export function loadUi<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(PREFIX + key);
    return v !== null && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch {
    return fallback; // storage disabled or unavailable
  }
}

/**
 * Read a stored value with no allow-list — for free-form state such as a date
 * range, where the caller validates the shape itself.
 */
export function loadUiRaw(key: string): string | null {
  try {
    return localStorage.getItem(PREFIX + key);
  } catch {
    return null;
  }
}

export function saveUi(key: string, value: string): void {
  try {
    localStorage.setItem(PREFIX + key, value);
  } catch {
    // Persisting UI state is best-effort; a failure must never break the app.
  }
}
