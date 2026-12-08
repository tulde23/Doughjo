//! Tauri command handlers — the bridge the React frontend invokes.
//!
//! IMPORTANT: async commands must NOT hold the storage Mutex across an `.await`
//! (the rusqlite Connection isn't Send and it would serialize all network IO).
//! The pattern here is: lock → copy out owned data → drop the guard → do async
//! work. `read_credentials` encapsulates the lock-and-copy for the common case.

use crate::auto_auth;
use crate::etrade;
use crate::keylo;
use crate::models::{
    Account, AccountBalance, AuthStatus, CacheStats, Credentials, Environment, Position, Quote,
    Transaction, TransactionsResult, Watchlist,
};
use crate::oauth;
use crate::AppState;
use tauri::State;

/// Parse E*TRADE's MMDDYYYY into Unix milliseconds (UTC). `end_of_day` snaps to
/// 23:59:59 so an inclusive end-date range covers the whole day.
fn mmddyyyy_to_ms(s: &str, end_of_day: bool) -> Option<i64> {
    if s.len() != 8 {
        return None;
    }
    let mm: u32 = s.get(0..2)?.parse().ok()?;
    let dd: u32 = s.get(2..4)?.parse().ok()?;
    let yyyy: i32 = s.get(4..8)?.parse().ok()?;
    let date = chrono::NaiveDate::from_ymd_opt(yyyy, mm, dd)?;
    let time = if end_of_day {
        chrono::NaiveTime::from_hms_opt(23, 59, 59)?
    } else {
        chrono::NaiveTime::from_hms_opt(0, 0, 0)?
    };
    Some(date.and_time(time).and_utc().timestamp_millis())
}

/// In-flight OAuth request token, held between `start_authorization` and
/// `complete_authorization` (the request token secret only lives in memory).
#[derive(Clone)]
pub struct PendingRequest {
    pub env: Environment,
    pub consumer_key: String,
    pub consumer_secret: String,
    pub request_token: String,
    pub request_token_secret: String,
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// True if an error from E*TRADE indicates the access token was rejected
/// (expired, inactive, or otherwise invalid) rather than a transient failure.
pub(crate) fn is_auth_error(msg: &str) -> bool {
    let m = msg.to_lowercase();
    m.contains("invalid access token")
        || m.contains("token_expired")
        || m.contains("token_rejected")
        || m.contains("oauth_problem")
        || m.contains("401")
}

/// Prefix the frontend recognizes to route the user back to the connect screen.
pub(crate) const AUTH_EXPIRED: &str =
    "AUTH_EXPIRED: E*TRADE rejected the access token (expired or invalid). Please reconnect.";

/// Attempt to reactivate an idle token. Returns true on success.
pub(crate) async fn try_renew(creds: &Credentials) -> bool {
    oauth::renew_access_token(
        creds.env.base(),
        &creds.consumer_key,
        &creds.consumer_secret,
        &creds.access_token,
        &creds.access_secret,
    )
    .await
    .is_ok()
}

/// Drop the stored token for the active environment so `get_auth_status` reports
/// disconnected and the UI shows the connect flow.
pub(crate) fn clear_active_token(state: &State<AppState>) {
    if let Ok(storage) = state.storage.lock() {
        let env = storage.active_environment();
        let _ = storage.delete_token(env);
    }
}

/// Build full Credentials for the active environment from stored data, or an
/// error if the user hasn't connected yet.
pub(crate) fn read_credentials(state: &State<AppState>) -> Result<Credentials, String> {
    let creds = consumer_keys(state)?.ok_or("no E*TRADE API keys loaded from Keylo")?;
    let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
    let env = storage.active_environment();
    let token = storage
        .get_token(env)
        .map_err(err)?
        .ok_or("not connected — authorize with E*TRADE first")?;
    Ok(Credentials {
        env,
        consumer_key: creds.consumer_key,
        consumer_secret: creds.consumer_secret,
        access_token: token.access_token,
        access_secret: token.access_secret,
    })
}

// ── Auth / connection ────────────────────────────────────────────────────────

#[tauri::command]
pub fn get_auth_status(state: State<AppState>) -> Result<AuthStatus, String> {
    get_auth_status_inner(&state)
}

/// Save new API keys: they go into Keylo (never the local DB) and are held in
/// memory for this session.
#[tauri::command]
pub async fn save_credentials(
    state: State<'_, AppState>,
    consumer_key: String,
    consumer_secret: String,
) -> Result<(), String> {
    let keys = keylo::ApiKeys {
        consumer_key: consumer_key.trim().to_string(),
        consumer_secret: consumer_secret.trim().to_string(),
    };
    let name = keylo_api_secret(&state);
    let to_write = keys.clone();
    tokio::task::spawn_blocking(move || keylo::write_api_keys(&name, &to_write))
        .await
        .map_err(err)??;
    *state.consumer.lock().map_err(|_| "consumer lock poisoned")? = Some(keys);
    // Production only — the app no longer exposes a sandbox toggle.
    let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
    storage.set_active_environment(Environment::Production).map_err(err)?;
    Ok(())
}

/// In-memory consumer key/secret (loaded from Keylo), if any.
fn consumer_keys(state: &State<AppState>) -> Result<Option<keylo::ApiKeys>, String> {
    Ok(state.consumer.lock().map_err(|_| "consumer lock poisoned")?.clone())
}

const KEYLO_API_SETTING: &str = "keylo_api_secret";

fn keylo_api_secret(state: &State<AppState>) -> String {
    state
        .storage
        .lock()
        .ok()
        .and_then(|s| s.get_setting(KEYLO_API_SETTING).ok().flatten())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| keylo::DEFAULT_API_SECRET.to_string())
}

/// Called once at startup, before anything that signs a request. Reads the
/// API keys from Keylo into memory. If Keylo doesn't have them yet but the
/// old local DB does, moves them into Keylo and deletes the local copy.
/// Returns whether keys are now available.
#[tauri::command]
pub async fn load_api_keys(state: State<'_, AppState>) -> Result<bool, String> {
    if consumer_keys(&state)?.is_some() {
        return Ok(true);
    }
    let name = keylo_api_secret(&state);
    let (env, legacy) = {
        let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
        let env = storage.active_environment();
        (env, storage.get_credentials(env).map_err(err)?)
    };

    let n = name.clone();
    let from_keylo = tokio::task::spawn_blocking(move || keylo::read_api_keys(&n))
        .await
        .map_err(err)?;
    let keys = match (from_keylo, legacy) {
        (Ok(Some(keys)), _) => Some(keys),
        (Ok(None), Some(old)) => {
            let keys = keylo::ApiKeys {
                consumer_key: old.consumer_key,
                consumer_secret: old.consumer_secret,
            };
            let (n, k) = (name.clone(), keys.clone());
            tokio::task::spawn_blocking(move || keylo::write_api_keys(&n, &k))
                .await
                .map_err(err)?
                .map_err(|e| format!("Couldn't move your API keys into Keylo: {e}"))?;
            Some(keys)
        }
        (Ok(None), None) => None,
        (Err(e), _) => return Err(format!("Couldn't read your E*TRADE API keys from Keylo. {e}")),
    };

    // Keylo is now the only copy: drop any local one.
    if keys.is_some() {
        let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
        storage.delete_credentials(env).map_err(err)?;
    }
    let loaded = keys.is_some();
    *state.consumer.lock().map_err(|_| "consumer lock poisoned")? = keys;
    Ok(loaded)
}

/// Step 1+2 of OAuth: fetch a request token and return the URL the user should
/// open in their browser to authorize. The request token is stashed in state
/// for `complete_authorization`.
#[tauri::command]
pub async fn start_authorization(state: State<'_, AppState>) -> Result<String, String> {
    start_authorization_inner(&state).await
}

async fn start_authorization_inner(state: &State<'_, AppState>) -> Result<String, String> {
    // Copy out the consumer creds without holding the lock across the await.
    let (env, consumer_key, consumer_secret) = {
        let creds = consumer_keys(state)?.ok_or("enter your consumer key and secret first")?;
        let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
        (storage.active_environment(), creds.consumer_key, creds.consumer_secret)
    };

    let rt = oauth::get_request_token(env.base(), &consumer_key, &consumer_secret)
        .await
        .map_err(err)?;

    let url = oauth::authorize_url(&consumer_key, &rt.token);

    {
        let mut pending = state.pending.lock().map_err(|_| "pending lock poisoned")?;
        *pending = Some(PendingRequest {
            env,
            consumer_key,
            consumer_secret,
            request_token: rt.token,
            request_token_secret: rt.token_secret,
        });
    }
    Ok(url)
}

/// Step 3 of OAuth: exchange the pending request token + the verifier code the
/// user copied from E*TRADE for an access token, then persist it.
#[tauri::command]
pub async fn complete_authorization(
    state: State<'_, AppState>,
    verifier: String,
) -> Result<AuthStatus, String> {
    complete_authorization_inner(&state, &verifier).await
}

async fn complete_authorization_inner(
    state: &State<'_, AppState>,
    verifier: &str,
) -> Result<AuthStatus, String> {
    let pending = {
        let guard = state.pending.lock().map_err(|_| "pending lock poisoned")?;
        guard
            .clone()
            .ok_or("no authorization in progress — start over")?
    };

    let at = oauth::get_access_token(
        pending.env.base(),
        &pending.consumer_key,
        &pending.consumer_secret,
        &pending.request_token,
        &pending.request_token_secret,
        verifier.trim(),
    )
    .await
    .map_err(err)?;

    {
        let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
        storage
            .save_token(pending.env, &at.token, &at.token_secret)
            .map_err(err)?;
        // Signed in again: automatic sign-in is back on.
        storage.set_setting(SIGNED_OUT_SETTING, "0").map_err(err)?;
    }
    {
        let mut guard = state.pending.lock().map_err(|_| "pending lock poisoned")?;
        *guard = None;
    }

    get_auth_status_inner(state)
}

/// Settings key for the Keylo secret holding the E*TRADE web login.
const KEYLO_LOGIN_SETTING: &str = "keylo_login_secret";

fn keylo_login_secret(state: &State<AppState>) -> String {
    state
        .storage
        .lock()
        .ok()
        .and_then(|s| s.get_setting(KEYLO_LOGIN_SETTING).ok().flatten())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| keylo::DEFAULT_LOGIN_SECRET.to_string())
}

#[tauri::command]
pub fn get_keylo_login(state: State<AppState>) -> String {
    keylo_login_secret(&state)
}

/// The Keylo entry holding the API keys (for Settings).
#[tauri::command]
pub fn get_keylo_api(state: State<AppState>) -> String {
    keylo_api_secret(&state)
}

/// Where Doughjo keeps its database and sign-in log (for Settings → About).
#[tauri::command]
pub fn get_data_dir() -> String {
    crate::storage::app_data_dir().to_string_lossy().into_owned()
}

#[tauri::command]
pub fn set_keylo_login(state: State<AppState>, name: String) -> Result<String, String> {
    let name = name.trim();
    let name = if name.is_empty() { keylo::DEFAULT_LOGIN_SECRET } else { name };
    let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
    storage.set_setting(KEYLO_LOGIN_SETTING, name).map_err(err)?;
    // A login read from the old entry no longer applies.
    *state.login.lock().map_err(|_| "login lock poisoned")? = None;
    Ok(name.to_string())
}

/// One Keylo entry's state, for the startup check page.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupItem {
    /// "api" | "login" | "otp"
    pub kind: &'static str,
    /// The Keylo entry name.
    pub secret: String,
    /// "ok" | "missing" | "incomplete" | "unavailable" | "warning" | "unchecked"
    pub state: &'static str,
    pub message: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupReport {
    /// False when something must be fixed before the app can work.
    pub ok: bool,
    pub items: Vec<SetupItem>,
}

/// What a failed Keylo read means: the entry isn't there, it's there but a
/// field is empty, or Keylo itself wouldn't give it (access revoked, Windows
/// Hello declined, Keylo not installed).
fn classify_keylo_error(e: &str) -> &'static str {
    if e.contains("No secret named") {
        "missing"
    } else if e.contains("needs both") || e.contains("has no ") {
        "incomplete"
    } else {
        "unavailable"
    }
}

/// Called first at startup: reads both E*TRADE entries from Keylo (the API keys
/// and the web login), keeps them in memory, and reports each one's state so the
/// UI can show a setup page instead of failing later. Values already passed in
/// by `keylo run` aren't read again.
#[tauri::command]
pub async fn check_keylo_setup(state: State<'_, AppState>) -> Result<SetupReport, String> {
    let mut items = Vec::new();

    // API keys (also moves legacy DB keys into Keylo).
    let api_name = keylo_api_secret(&state);
    let api = match load_api_keys(state.clone()).await {
        Ok(true) => SetupItem { kind: "api", secret: api_name, state: "ok", message: String::new() },
        Ok(false) => SetupItem {
            kind: "api",
            secret: api_name.clone(),
            state: "missing",
            message: format!("Keylo has no entry named '{api_name}'. Enter your E*TRADE consumer key and secret to create it."),
        },
        Err(e) => SetupItem { kind: "api", secret: api_name, state: classify_keylo_error(&e), message: e },
    };
    items.push(api);

    // Web login (+ whether an authenticator is set up).
    let login_name = keylo_login_secret(&state);
    let cached = state.login.lock().map_err(|_| "login lock poisoned")?.is_some();
    if cached {
        items.push(SetupItem { kind: "login", secret: login_name.clone(), state: "ok", message: String::new() });
        items.push(SetupItem {
            kind: "otp",
            secret: login_name,
            state: "unchecked",
            message: "Checked when you sign in.".into(),
        });
    } else {
        let n = login_name.clone();
        let read = tokio::task::spawn_blocking(move || keylo::read_login_and_otp(&n))
            .await
            .map_err(err)?;
        match read {
            Ok((login, has_otp)) => {
                *state.login.lock().map_err(|_| "login lock poisoned")? = Some(login);
                items.push(SetupItem { kind: "login", secret: login_name.clone(), state: "ok", message: String::new() });
                items.push(if has_otp {
                    SetupItem { kind: "otp", secret: login_name, state: "ok", message: String::new() }
                } else {
                    SetupItem {
                        kind: "otp",
                        secret: login_name.clone(),
                        state: "warning",
                        message: format!(
                            "'{login_name}' has no authenticator (totp). E*TRADE asks for a security code, so sign-in will stop and show the E*TRADE window."
                        ),
                    }
                });
            }
            Err(e) => items.push(SetupItem {
                kind: "login",
                secret: login_name,
                state: classify_keylo_error(&e),
                message: format!("Couldn't read your E*TRADE login from Keylo. {e}"),
            }),
        }
    }

    let ok = items.iter().all(|i| matches!(i.state, "ok" | "warning" | "unchecked"));
    Ok(SetupReport { ok, items })
}

/// Whole OAuth flow with no pasting: read the E*TRADE login from Keylo, sign in
/// and approve in a hidden webview, capture the verification code, and exchange
/// it for an access token. The window only appears if E*TRADE needs the user.
#[tauri::command]
pub async fn auto_authorize(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<AuthStatus, String> {
    use tauri::Emitter;
    let secret = keylo_login_secret(&state);
    let _ = app.emit(auto_auth::STATUS_EVENT, "Getting your E*TRADE login from Keylo…");
    // Launched through `keylo run`? Then the login is already in memory and no
    // Windows Hello prompt is needed. Otherwise read it now (one prompt).
    let cached = state.login.lock().map_err(|_| "login lock poisoned")?.clone();
    let login = match cached {
        Some(l) => l,
        None => {
            let name = secret.clone();
            tokio::task::spawn_blocking(move || keylo::read_login(&name))
                .await
                .map_err(err)?
                .map_err(|e| format!("Couldn't read your E*TRADE login from Keylo. {e}"))?
        }
    };

    let _ = app.emit(auto_auth::STATUS_EVENT, "Requesting an E*TRADE session…");
    let url = start_authorization_inner(&state).await?;
    // E*TRADE with an authenticator wants the current code at logon. Take it
    // from Keylo at the start of a fresh 30-second window so it can't expire
    // mid-login. No code set up in Keylo: password only.
    let secs_in = (chrono::Utc::now().timestamp() % 30) as u64;
    if secs_in > 18 {
        let _ = app.emit(auto_auth::STATUS_EVENT, "Waiting for a fresh security code…");
        tokio::time::sleep(std::time::Duration::from_secs(31 - secs_in)).await;
    }
    let _ = app.emit(auto_auth::STATUS_EVENT, "Getting your security code from Keylo…");
    let name = secret.clone();
    let login_code = tokio::task::spawn_blocking(move || keylo::read_otp(&name))
        .await
        .map_err(err)?
        .ok();
    let verifier = auto_auth::capture_verifier(&app, &url, login, login_code, &secret).await?;

    let _ = app.emit(auto_auth::STATUS_EVENT, "Finishing authorization…");
    complete_authorization_inner(&state, &verifier).await
}

#[tauri::command]
pub fn disconnect(state: State<AppState>) -> Result<AuthStatus, String> {
    {
        let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
        let env = storage.active_environment();
        storage.delete_token(env).map_err(err)?;
        // Remembered across restarts: no automatic sign-in until the user signs in.
        storage.set_setting(SIGNED_OUT_SETTING, "1").map_err(err)?;
    }
    get_auth_status(state)
}

/// Set by `disconnect`, cleared by a completed sign-in. While set the app
/// doesn't sign in on its own.
const SIGNED_OUT_SETTING: &str = "signed_out";

/// Non-command variant so other commands can reuse it without re-borrowing.
fn get_auth_status_inner(state: &State<AppState>) -> Result<AuthStatus, String> {
    let has_credentials = consumer_keys(state)?.is_some();
    let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
    let env = storage.active_environment();
    let connected = storage.get_token(env).map_err(err)?.is_some();
    let signed_out = storage.get_setting(SIGNED_OUT_SETTING).ok().flatten().as_deref() == Some("1");
    Ok(AuthStatus {
        environment: env.as_str().to_string(),
        has_credentials,
        connected,
        signed_out,
    })
}

// ── Data ─────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn list_accounts(state: State<'_, AppState>) -> Result<Vec<Account>, String> {
    let creds = read_credentials(&state)?;
    match etrade::list_accounts(&creds).await {
        Ok(v) => Ok(v),
        Err(e) if is_auth_error(&e.to_string()) => {
            // Idle token? renew and retry once. Otherwise clear and reconnect.
            if try_renew(&creds).await {
                if let Ok(v) = etrade::list_accounts(&creds).await {
                    return Ok(v);
                }
            }
            clear_active_token(&state);
            Err(AUTH_EXPIRED.to_string())
        }
        Err(e) => Err(err(e)),
    }
}

/// Fetch transactions for a date range. The live API is queried and its results
/// are upserted into the local cache; the response is then read back FROM the
/// cache, so it includes older rows the API no longer returns (and survives a
/// failed live fetch). See storage.rs `transactions` table.
#[tauri::command]
pub async fn fetch_transactions(
    state: State<'_, AppState>,
    account_id_key: String,
    start_date: Option<String>,
    end_date: Option<String>,
) -> Result<TransactionsResult, String> {
    let creds = read_credentials(&state)?;

    // Live fetch first (no lock held across the await). May fail offline / on
    // an expired token — in that case we fall back to the cache below.
    let mut api_res = etrade::list_transactions(
        &creds,
        &account_id_key,
        start_date.as_deref(),
        end_date.as_deref(),
    )
    .await;

    // Idle token? try to reactivate and re-fetch once before falling back.
    if let Err(e) = &api_res {
        if is_auth_error(&e.to_string()) && try_renew(&creds).await {
            api_res = etrade::list_transactions(
                &creds,
                &account_id_key,
                start_date.as_deref(),
                end_date.as_deref(),
            )
            .await;
        }
    }

    let start_ms = start_date.as_deref().and_then(|s| mmddyyyy_to_ms(s, false)).unwrap_or(0);
    let end_ms = end_date.as_deref().and_then(|s| mmddyyyy_to_ms(s, true)).unwrap_or(i64::MAX);

    let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
    let env = creds.env;

    let mut api_error = None;
    let mut api_count = 0;
    match api_res {
        Ok(txns) => {
            api_count = txns.len();
            storage.upsert_transactions(env, &account_id_key, &txns).map_err(err)?;
        }
        Err(e) => api_error = Some(e.to_string()),
    }

    let transactions = storage
        .query_transactions(env, &account_id_key, start_ms, end_ms)
        .map_err(err)?;
    let cached_count = transactions.len();
    let (total_cached, earliest_cached_ms, latest_cached_ms) =
        storage.cache_stats(env, &account_id_key).map_err(err)?;

    // If the live fetch failed AND nothing is cached, surface a hard error so
    // the UI can prompt a reconnect rather than silently showing nothing. For
    // an auth failure, drop the token and signal a reconnect.
    if let Some(e) = &api_error {
        if is_auth_error(e) {
            drop(storage);
            clear_active_token(&state);
            if total_cached == 0 {
                return Err(AUTH_EXPIRED.to_string());
            }
            // Cache can still serve the view; tell the user to reconnect for live data.
            return Ok(TransactionsResult {
                transactions,
                api_count,
                cached_count,
                earliest_cached_ms,
                latest_cached_ms,
                total_cached,
                api_error: Some(AUTH_EXPIRED.to_string()),
            });
        }
        if total_cached == 0 {
            return Err(e.clone());
        }
    }

    Ok(TransactionsResult {
        transactions,
        api_count,
        cached_count,
        earliest_cached_ms,
        latest_cached_ms,
        total_cached,
        api_error,
    })
}

/// Delete a manual/imported cached transaction by id. Returns refreshed stats.
#[tauri::command]
pub fn delete_transaction(
    state: State<AppState>,
    account_id_key: String,
    transaction_id: String,
) -> Result<CacheStats, String> {
    let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
    let env = storage.active_environment();
    storage
        .delete_transaction(env, &account_id_key, &transaction_id)
        .map_err(err)?;
    let (count, earliest_ms, latest_ms) = storage.cache_stats(env, &account_id_key).map_err(err)?;
    Ok(CacheStats { count, earliest_ms, latest_ms, fetched: 0, api_error: None })
}

/// Replace a manual/imported cached transaction with an edited version.
#[tauri::command]
pub fn update_transaction(
    state: State<AppState>,
    account_id_key: String,
    transaction_id: String,
    transaction: Transaction,
) -> Result<CacheStats, String> {
    let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
    let env = storage.active_environment();
    storage
        .update_transaction(env, &account_id_key, &transaction_id, &transaction)
        .map_err(err)?;
    let (count, earliest_ms, latest_ms) = storage.cache_stats(env, &account_id_key).map_err(err)?;
    Ok(CacheStats { count, earliest_ms, latest_ms, fetched: 0, api_error: None })
}

/// Read ALL cached transactions for an account from the local DB — no API call.
/// The frontend filters by date range client-side, so this is the normal
/// display path; the live API is only touched by `sync_transactions`. Works even
/// when offline or the token has expired.
#[tauri::command]
pub fn load_cached_transactions(
    state: State<AppState>,
    account_id_key: String,
) -> Result<TransactionsResult, String> {
    let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
    let env = storage.active_environment();
    let transactions = storage
        .query_transactions(env, &account_id_key, 0, i64::MAX)
        .map_err(err)?;
    let cached_count = transactions.len();
    let (total_cached, earliest_cached_ms, latest_cached_ms) =
        storage.cache_stats(env, &account_id_key).map_err(err)?;
    Ok(TransactionsResult {
        transactions,
        api_count: 0,
        cached_count,
        earliest_cached_ms,
        latest_cached_ms,
        total_cached,
        api_error: None,
    })
}

/// Pull the full history window (3 years) into the local cache in one shot, so
/// the cache keeps accumulating history before the API drops it. E*TRADE may
/// truncate older rows server-side; the cache stores whatever is returned.
#[tauri::command]
pub async fn sync_transactions(
    state: State<'_, AppState>,
    account_id_key: String,
) -> Result<CacheStats, String> {
    use chrono::Datelike;
    let creds = read_credentials(&state)?;

    let end = chrono::Utc::now();
    let start = end - chrono::Duration::days(1095);
    let fmt = |d: chrono::DateTime<chrono::Utc>| {
        format!("{:02}{:02}{:04}", d.month(), d.day(), d.year())
    };
    let mut api_res =
        etrade::list_transactions(&creds, &account_id_key, Some(&fmt(start)), Some(&fmt(end))).await;
    if let Err(e) = &api_res {
        if is_auth_error(&e.to_string()) && try_renew(&creds).await {
            api_res = etrade::list_transactions(&creds, &account_id_key, Some(&fmt(start)), Some(&fmt(end))).await;
        }
    }

    let mut auth_failed = false;
    let (mut api_error, mut fetched) = (None, 0usize);
    {
        let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
        let env = creds.env;
        match api_res {
            Ok(txns) => {
                fetched = txns.len();
                storage.upsert_transactions(env, &account_id_key, &txns).map_err(err)?;
            }
            Err(e) => {
                let msg = e.to_string();
                if is_auth_error(&msg) {
                    auth_failed = true;
                    api_error = Some(AUTH_EXPIRED.to_string());
                } else {
                    api_error = Some(msg);
                }
            }
        }
        let (count, earliest_ms, latest_ms) =
            storage.cache_stats(env, &account_id_key).map_err(err)?;
        if !auth_failed {
            return Ok(CacheStats { count, earliest_ms, latest_ms, fetched, api_error });
        }
        // fall through to clear the token after releasing the lock
        let stats = CacheStats { count, earliest_ms, latest_ms, fetched, api_error };
        drop(storage);
        clear_active_token(&state);
        return Ok(stats);
    }
}

/// Write a text file (used by the CSV export). The path comes from the native
/// save dialog on the frontend; we write it with std::fs so no fs-plugin scope
/// configuration is needed.
#[tauri::command]
pub fn write_text_file(path: String, contents: String) -> Result<(), String> {
    std::fs::write(&path, contents).map_err(|e| format!("failed to write {}: {}", path, e))
}

/// Read a text file (used by the CSV import). Path comes from the native open
/// dialog on the frontend.
#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| format!("failed to read {}: {}", path, e))
}

/// Merge externally-parsed transactions (from a CSV import) into the local
/// cache for the active environment, deduping by content. Returns the resulting
/// cache stats with `fetched` set to the number of newly-inserted rows.
#[tauri::command]
pub fn import_transactions(
    state: State<AppState>,
    account_id_key: String,
    transactions: Vec<Transaction>,
) -> Result<CacheStats, String> {
    let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
    let env = storage.active_environment();
    let inserted = storage
        .import_transactions(env, &account_id_key, &transactions)
        .map_err(err)?;
    let (count, earliest_ms, latest_ms) = storage.cache_stats(env, &account_id_key).map_err(err)?;
    Ok(CacheStats {
        count,
        earliest_ms,
        latest_ms,
        fetched: inserted,
        api_error: None,
    })
}

#[tauri::command]
pub async fn get_quote(state: State<'_, AppState>, symbol: String) -> Result<Quote, String> {
    let creds = read_credentials(&state)?;
    match etrade::get_quote(&creds, symbol.trim()).await {
        Ok(q) => Ok(q),
        Err(e) if is_auth_error(&e.to_string()) => {
            if try_renew(&creds).await {
                if let Ok(q) = etrade::get_quote(&creds, symbol.trim()).await {
                    return Ok(q);
                }
            }
            clear_active_token(&state);
            Err(AUTH_EXPIRED.to_string())
        }
        Err(e) => Err(err(e)),
    }
}

/// Current holdings for an account from the View Portfolio API.
#[tauri::command]
pub async fn get_portfolio(
    state: State<'_, AppState>,
    account_id_key: String,
) -> Result<Vec<Position>, String> {
    let creds = read_credentials(&state)?;
    match etrade::get_portfolio(&creds, &account_id_key).await {
        Ok(v) => Ok(v),
        Err(e) if is_auth_error(&e.to_string()) => {
            if try_renew(&creds).await {
                if let Ok(v) = etrade::get_portfolio(&creds, &account_id_key).await {
                    return Ok(v);
                }
            }
            clear_active_token(&state);
            Err(AUTH_EXPIRED.to_string())
        }
        Err(e) => Err(err(e)),
    }
}

/// Cash + total value for an account from the Account Balance API.
#[tauri::command]
pub async fn get_balance(
    state: State<'_, AppState>,
    account_id_key: String,
    inst_type: String,
) -> Result<AccountBalance, String> {
    let creds = read_credentials(&state)?;
    match etrade::get_balance(&creds, &account_id_key, &inst_type).await {
        Ok(v) => Ok(v),
        Err(e) if is_auth_error(&e.to_string()) => {
            if try_renew(&creds).await {
                if let Ok(v) = etrade::get_balance(&creds, &account_id_key, &inst_type).await {
                    return Ok(v);
                }
            }
            clear_active_token(&state);
            Err(AUTH_EXPIRED.to_string())
        }
        Err(e) => Err(err(e)),
    }
}

/// Batch quote lookup for every symbol passed in (chunked by 25 server-side).
#[tauri::command]
pub async fn get_quotes(
    state: State<'_, AppState>,
    symbols: Vec<String>,
) -> Result<Vec<Quote>, String> {
    let creds = read_credentials(&state)?;
    match etrade::get_quotes(&creds, &symbols).await {
        Ok(v) => Ok(v),
        Err(e) if is_auth_error(&e.to_string()) => {
            if try_renew(&creds).await {
                if let Ok(v) = etrade::get_quotes(&creds, &symbols).await {
                    return Ok(v);
                }
            }
            clear_active_token(&state);
            Err(AUTH_EXPIRED.to_string())
        }
        Err(e) => Err(err(e)),
    }
}

// ── Watchlists ───────────────────────────────────────────────────────────────
//
// Entirely local — E*TRADE's API has no watchlist resource, so these commands
// only read and write the app's own DB. Each mutation returns the full list set
// so the frontend refreshes from one round trip.

fn watchlists(state: &State<AppState>) -> Result<Vec<Watchlist>, String> {
    let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
    storage.list_watchlists().map_err(err)
}

#[tauri::command]
pub fn list_watchlists(state: State<AppState>) -> Result<Vec<Watchlist>, String> {
    watchlists(&state)
}

#[tauri::command]
pub fn create_watchlist(state: State<AppState>, name: String) -> Result<Vec<Watchlist>, String> {
    {
        let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
        storage.create_watchlist(&name).map_err(err)?;
    }
    watchlists(&state)
}

#[tauri::command]
pub fn delete_watchlist(state: State<AppState>, name: String) -> Result<Vec<Watchlist>, String> {
    {
        let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
        storage.delete_watchlist(&name).map_err(err)?;
    }
    watchlists(&state)
}

#[tauri::command]
pub fn add_watchlist_symbol(
    state: State<AppState>,
    name: String,
    symbol: String,
) -> Result<Vec<Watchlist>, String> {
    {
        let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
        storage.add_watchlist_symbol(&name, &symbol).map_err(err)?;
    }
    watchlists(&state)
}

#[tauri::command]
pub fn remove_watchlist_symbol(
    state: State<AppState>,
    name: String,
    symbol: String,
) -> Result<Vec<Watchlist>, String> {
    {
        let storage = state.storage.lock().map_err(|_| "storage lock poisoned")?;
        storage.remove_watchlist_symbol(&name, &symbol).map_err(err)?;
    }
    watchlists(&state)
}
