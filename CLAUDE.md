# CLAUDE.md — AI Assistant Context for Doughjo (E\*TRADE transaction viewer)

## Project Overview

Doughjo is a native desktop app (Tauri 2 + React) that pulls E\*TRADE account
transaction history and plots buy/sell points, with keychain-encrypted local storage
and custom SVG charts.

## Tech Stack

| Layer | Technology |
|-------|------------|
| Backend | Rust (Tauri 2) |
| Frontend | React 18 + TypeScript + Vite |
| Persistence | SQLite via `rusqlite` (bundled) |
| Secret security | XOR + base64, key in OS keychain via `keyring` |
| HTTP | `reqwest` |
| Auth | OAuth 1.0a (HMAC-SHA1), hand-rolled in `oauth.rs` |

## Project Structure

```
src/                         # React frontend
├── main.tsx                 # entry; disables right-click menu
├── App.tsx                  # bootstrap: auth check → ConnectView or main UI
├── api.ts                   # invoke() wrappers — CAMELCASE keys
├── types.ts                 # TS interfaces mirroring Rust serde structs
├── styles.css               # CSS variables + all styling
└── components/
    ├── SplashScreen.tsx     # startup splash overlay
    ├── ConnectView.tsx      # consumer key/secret + OAuth verifier paste flow
    ├── AccountPicker.tsx    # account dropdown
    ├── Toolbar.tsx          # date range, symbol filter, view toggle, refresh
    ├── TransactionsTable.tsx# sortable/filterable table
    ├── TradeTimeline.tsx    # scatter of trades over time by amount
    ├── PriceChart.tsx       # per-symbol fill-price line + buy/sell markers
    └── SettingsDialog.tsx   # credentials, environment, disconnect
src-tauri/                   # Rust backend
├── Cargo.toml, build.rs, tauri.conf.json
├── .cargo/config.toml       # static CRT linking on Windows
├── capabilities/default.json
└── src/
    ├── main.rs              # bootstrap, panic logger, AppState, cmd registration
    ├── oauth.rs             # OAuth 1.0a signing + 3-legged flow
    ├── auto_auth.rs         # hidden-webview sign-in: fills login, clicks Accept, captures verifier
    ├── keylo.rs             # reads the E*TRADE web login / 2FA code via the `keylo` CLI
    ├── etrade.rs            # API client: accounts, transactions, quotes
    ├── models.rs            # serde structs + normalized Trade
    ├── storage.rs           # SQLite + keychain + XOR encryption
    └── commands.rs          # #[tauri::command] handlers
```

## Critical Conventions

### Tauri 2 invoke() key naming
Rust command params are snake_case; **TypeScript invoke keys MUST be camelCase**.
Tauri 2 auto-converts. `invoke("fetch_transactions", { accountIdKey, startDate })`.

### Secret security
`storage.rs::get_or_create_key()` generates 32 random bytes stored as hex in the OS
keychain (`keyring` service `doughjo`; the pre-rename `etrade-viewer` key is copied over once). `access_token` and `access_secret` are
XOR+base64 encrypted at rest. Non-secret columns are cleartext.

Sign-in is automatic: when there's no E*TRADE session, `App.tsx` `autoConnect` runs
`auto_authorize` on the splash (progress from `auto-auth-status`), at startup and when a
token expires mid-session. Only a failure opens `ConnectView`, with the error. Logging
out (Settings → Disconnect) sets the `signed_out` setting (`AuthStatus.signedOut`):
then nothing signs in on its own, even after a restart, and `SignedOutView` offers Sign
in / Other sign-in options. A completed sign-in clears it.

Startup runs `check_keylo_setup` (not `load_api_keys` directly): it loads the API keys,
reads the web login once (cached in `AppState.login`, so sign-in doesn't read it again)
and notes whether the login has a `totp` field. Any entry missing, with an empty field,
or refused by Keylo opens `KeyloSetupView` (Retry / Enter API keys / Continue anyway); a
missing authenticator is only a warning toast. Values Keylo already handed over stay in
memory: revoking access in Keylo takes effect at the next start. E*TRADE error pages
are reduced to their title (`etrade::readable_body`), never shown as raw HTML.

The consumer key/secret are NOT in the DB: they live in Keylo (`ETrade/etrade-api-key`, type
`api_key`: `key_id` = consumer key, `secret` = consumer secret; override the name with
the `keylo_api_secret` setting). `load_api_keys` (called first at startup) reads them
into `AppState.consumer` (memory only). If Keylo lacks them but the legacy `credentials`
table has a row, it moves them into Keylo and deletes the row. `save_credentials` writes
to Keylo (secret piped over stdin, never argv).

Preferred launch: `scripts/launch-with-keylo.ps1` (`-Dev [-Port N]` for the debug
build). It runs the app under `keylo run`, which passes `ETRADE_CONSUMER_KEY`,
`ETRADE_CONSUMER_SECRET`, `ETRADE_USERNAME` and `ETRADE_PASSWORD`. `main()` takes them via
`keylo::take_from_env()` (and removes them from the process env) before anything else
starts. Why: every `keylo get` is a *reveal* and always asks Windows Hello fresh, while
`keylo run` is a *use* that can ride Keylo's session unlock, so this is at most one prompt
per launch. Launched any other way, the app falls back to `keylo get` (one prompt per
read). A 2FA code (`keylo otp`) is still read on demand: `keylo run` would only give the
code as it was at launch.

### OAuth 1.0a (the tricky part — `oauth.rs`)
3-legged flow with HMAC-SHA1 signatures and `oauth_callback=oob`:
1. `get_request_token` → GET `/oauth/request_token`
2. user authorizes at `https://us.etrade.com/e/t/etws/authorize?key=...&token=...`,
   copies a verification code
3. `get_access_token` (passes `oauth_verifier`) → GET `/oauth/access_token`
Signature base string = `METHOD&pctEncode(url)&pctEncode(sorted params)`;
signing key = `pctEncode(consumer_secret)&pctEncode(token_secret)`.
E\*TRADE percent-encoding must follow RFC 3986 (only `A-Za-z0-9-._~` unreserved).

### Hands-free authorization (`auto_auth.rs` + `keylo.rs`)
`auto_authorize` reads the web login from Keylo (`keylo get <secret> --both`, default
secret `ETrade/etrade-login`, configurable via the `keylo_login_secret` setting), then loads
the authorize URL in a **hidden** `etrade-auth` webview. An injected script (only on
`https://*.etrade.com`) fills the login, asks Rust for a 2FA code (`keylo otp`) if
challenged, clicks Accept and reads the verifier. The page signals back by navigating to
`https://doughjo.invalid/signal?kind=...`, intercepted and cancelled in
`on_navigation`; the auth window is intentionally in NO capability (no IPC for remote
pages). Unrecognised pages, a failed login, or 45s with no progress reveal the window
so the user can finish by hand; the code is still captured. A `sessionStorage` flag
stops the script from submitting the password twice (account-lockout guard).
Selectors are heuristics: if E\*TRADE changes its pages, the window just shows up.

### E\*TRADE API facts
- Base: prod `https://api.etrade.com`, sandbox `https://apisb.etrade.com`.
- `GET /v1/accounts/list` → `accountIdKey` (use that, NOT `accountId`, in later calls).
- `GET /v1/accounts/{accountIdKey}/transactions?startDate=MMDDYYYY&endDate=MMDDYYYY&count=50&marker=...`
  — paginate via `marker`/`moreTransactions`. `transactionDate` is Unix **ms**.
  `brokerage.transactionType` is the buy/sell side; `brokerage.product.symbol`,
  `.quantity`, `.price`, `amount` carry the trade.
- `GET /v1/market/quote/{symbol}` → current quote only (no historical OHLC exists).
- Access tokens expire at midnight US Eastern; 2h inactivity needs renew.

### Charts
Custom inline SVG — no charting library, CSP-safe.
The PriceChart line is built from the user's own fill prices (E\*TRADE has no price
history API), so it is explicitly labeled as such in the UI.

## Common gotchas
1. Windows linker errors → build from Developer PowerShell for VS.
2. `invoke()` key mismatch → JS keys must be camelCase.
3. OAuth 401 `oauth_problem=signature_invalid` → percent-encoding or base-string
   ordering bug; params must be sorted after encoding and the URL must exclude query.
4. Empty transactions → check the date range (MMDDYYYY) and that you used
   `accountIdKey` not `accountId`.
5. Icons missing during build → `npx @tauri-apps/cli icon src-tauri/icons/icon.png`.

## Releases and updates (Windows only)
- `.github/workflows/release.yml`: on push to `main` (shipped paths) or by hand. Stamps
  `<major>.<minor>.<run number>` (`.github/stamp-version.sh`; major.minor from
  `tauri.conf.json`), builds the NSIS installer with `createUpdaterArtifacts`, writes
  `latest.json`, publishes release `v<version>` as latest on public `tulde23/Doughjo`.
- Updater: `tauri-plugin-updater` reads
  `https://github.com/tulde23/Doughjo/releases/latest/download/latest.json`; signatures
  checked against `plugins.updater.pubkey`. Private key: GitHub secret
  `TAURI_SIGNING_PRIVATE_KEY` (no password) and Keylo `ETrade/doughjo-updater-key`.
  `UpdateBanner.tsx` offers Install and restart (passive NSIS install).
- Installer (`installMode: currentUser`) adds its folder to the user PATH via
  `src-tauri/windows/hooks.nsh`, so `keylo run ... -- doughjo` (and `--allow-command
  doughjo`) can find it by name. Release builds started without secrets re-run
  themselves under `keylo run` (`keylo::relaunch_through_keylo`, `--via-keylo` stops loops),
  except when Keylo started them as one of its Apps (`keylo launch`, or a shortcut Keylo
  rewrote; `KEYLO_APP` is set). Then the process already holds a key for that run, `keylo get`
  / `keylo otp` read the app's secrets with it (no extra prompt), and `keylo_exe()` uses
  `KEYLO_EXE`, the keylo that started it. Restarting under `keylo run` there made the app exit
  at once.
- Debug: `scripts/launch-with-keylo.ps1 -Dev [-Port N]` builds `doughjo.exe`, runs Vite,
  and starts `doughjo` from `target\debug` under Keylo (no Rust hot reload).
- Sign-in trace: `%APPDATA%\Doughjo\auth.log` (pages, signals, E*TRADE error text; never
  credentials). With an authenticator in Keylo the code is sent with the login (separate
  field if present, else appended to the password, which is what E*TRADE's logon takes).
- Icons: edit `src-tauri/icons/doughjo.svg`, then `npx tauri icon src-tauri/icons/doughjo.svg`.
  Brand: dojo ink + belt gold (`styles.css` :root), Space Grotesk / Inter / JetBrains Mono
  bundled via @fontsource. Canvas: https://claude.ai/artifact/7cxhL2KDUiLeqUjzMyN72B
