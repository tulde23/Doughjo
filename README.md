# Doughjo

*(formerly E\*TRADE Transaction Viewer)*

A native Windows desktop app (Tauri 2 + React + Rust) that pulls your E\*TRADE
account transaction history and visualizes **buy/sell points** — both as a
sortable/filterable transactions table and as a per-symbol chart with green buy /
red sell markers.

Built in the same mold as the `go-logviewer` app: React 18 + TypeScript + Vite
frontend, Rust backend, OS-keychain-encrypted secrets.

## Features

- **OAuth 1.0a** connection to E\*TRADE (production by default; sandbox toggle in
  Settings). Consumer key/secret and access tokens are stored encrypted in the OS
  keychain — never on disk in the clear.
- **Accounts** list + per-account **transaction history** (up to ~2 years).
- **Table view** — every transaction, sortable by date/type/symbol/qty/price/amount,
  with a symbol/text filter. Buys tinted green, sells red.
- **Chart view** — pick a symbol to see a price line built from your executed fill
  prices over time, with buy/sell markers and hover tooltips. (E\*TRADE exposes no
  historical OHLC, so the line is reconstructed from your fills plus an optional live
  quote anchor.)

## Prerequisites

- Node.js + npm
- Rust toolchain (`rustup`, MSVC target on Windows)
- On Windows: **build from "Developer PowerShell for VS"** (linker needs the MSVC
  environment), and WebView2 runtime (ships with Windows 11).
- E\*TRADE API keys. Production requires an approved E\*TRADE API agreement; sandbox
  keys work against `apisb.etrade.com` and return canned sample data.

## Develop / run

```bash
npm install
npm run tauri:dev      # launch the app in dev mode
npm run tauri:build    # produce a Windows installer (NSIS/MSI)
```

## First-run connection flow

1. Launch the app → enter your E\*TRADE **consumer key** and **consumer secret**.
2. Click **Connect** — the app opens the E\*TRADE authorization page in your browser.
3. Log in, approve access, copy the **verification code** E\*TRADE shows you.
4. Paste the code back into the app. It exchanges it for an access token (stored
   encrypted) and loads your accounts.

E\*TRADE access tokens expire at midnight US Eastern; when that happens the app
re-prompts for a fresh verification code.

## Architecture

See `CLAUDE.md` for module-by-module detail.
