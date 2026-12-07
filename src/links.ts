import { open } from "@tauri-apps/plugin-shell";

/** E*TRADE's web quote (snapshot) page for a symbol. */
export function etradeQuoteUrl(symbol: string): string {
  return `https://us.etrade.com/etx/mkt/quotes?symbol=${encodeURIComponent(symbol.trim().toUpperCase())}#/snapshot`;
}

/** Open a symbol's E*TRADE quote page in the default browser. */
export function openSymbol(symbol: string): void {
  const s = symbol.trim();
  if (!s) return;
  open(etradeQuoteUrl(s)).catch(() => {
    /* ignore — nothing else to do if the OS can't open a browser */
  });
}
