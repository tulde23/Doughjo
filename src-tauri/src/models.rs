//! Serde models for E*TRADE responses + normalized types the frontend consumes.
//!
//! E*TRADE wraps most responses in an outer object (e.g. `AccountListResponse`),
//! sometimes with single-element arrays serialized as a bare object. We keep the
//! deserialization tolerant and expose clean, flat structs to the UI.

use serde::{Deserialize, Serialize};

// ── Environment & credentials ────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Environment {
    Sandbox,
    Production,
}

impl Environment {
    pub fn base(&self) -> &'static str {
        match self {
            Environment::Sandbox => "https://apisb.etrade.com",
            Environment::Production => "https://api.etrade.com",
        }
    }
    pub fn as_str(&self) -> &'static str {
        match self {
            Environment::Sandbox => "sandbox",
            Environment::Production => "production",
        }
    }
    pub fn from_str(s: &str) -> Environment {
        match s {
            "sandbox" => Environment::Sandbox,
            _ => Environment::Production,
        }
    }
}

/// Everything needed to sign an authenticated API request.
#[derive(Debug, Clone)]
pub struct Credentials {
    pub env: Environment,
    pub consumer_key: String,
    pub consumer_secret: String,
    pub access_token: String,
    pub access_secret: String,
}

/// Reported to the frontend on startup so it can decide whether to show the
/// connect flow or the main UI.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    pub environment: String,
    /// True if consumer key/secret are stored for the active environment.
    pub has_credentials: bool,
    /// True if a usable access token is stored for the active environment.
    pub connected: bool,
    /// The user logged out (Settings → Disconnect): don't sign in on our own.
    pub signed_out: bool,
}

// ── Accounts ─────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub account_id: String,
    /// The opaque key used in transaction/balance URLs — NOT account_id.
    pub account_id_key: String,
    pub account_type: String,
    pub account_name: String,
    pub account_status: String,
    pub institution_type: String,
}

// ── Transactions ─────────────────────────────────────────────────────────────

/// Side of a trade, derived from `brokerage.transactionType`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Buy,
    Sell,
    Other,
}

impl Side {
    pub fn as_str(&self) -> &'static str {
        match self {
            Side::Buy => "buy",
            Side::Sell => "sell",
            Side::Other => "other",
        }
    }
    pub fn from_str(s: &str) -> Side {
        match s {
            "buy" => Side::Buy,
            "sell" => Side::Sell,
            _ => Side::Other,
        }
    }
}

/// One transaction, normalized for the UI. Non-trade rows (transfers, dividends,
/// interest, fees) keep `side = Other` and have a zero/empty symbol so the chart
/// can filter them out while the table still shows them.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transaction {
    pub transaction_id: String,
    /// Unix milliseconds (as given by E*TRADE).
    pub date_ms: i64,
    pub transaction_type: String,
    pub description: String,
    pub symbol: String,
    pub security_type: String,
    pub side: Side,
    pub quantity: f64,
    pub price: f64,
    pub amount: f64,
    pub fee: f64,
}

/// Returned by `fetch_transactions`: the merged cache view for a range, plus
/// metadata about what came from the live API vs the local cache. If the live
/// fetch failed (offline / expired token) `api_error` is set and the cached
/// rows are still returned so the user keeps seeing data.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransactionsResult {
    pub transactions: Vec<Transaction>,
    /// How many rows the live API returned this fetch.
    pub api_count: usize,
    /// How many rows the cache returned for the requested range.
    pub cached_count: usize,
    /// Overall span of cached rows for this account (across all ranges).
    pub earliest_cached_ms: Option<i64>,
    pub latest_cached_ms: Option<i64>,
    pub total_cached: usize,
    pub api_error: Option<String>,
}

/// Returned by `sync_transactions` after pulling the full API window into cache.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub count: usize,
    pub earliest_ms: Option<i64>,
    pub latest_ms: Option<i64>,
    /// Rows the API returned during this sync.
    pub fetched: usize,
    pub api_error: Option<String>,
}

/// One current holding from the View Portfolio API (QUICK view).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Position {
    pub symbol: String,
    pub description: String,
    pub quantity: f64,
    pub price_paid: f64,
    pub last_trade: f64,
    pub market_value: f64,
    pub total_gain: f64,
    pub total_gain_pct: f64,
    pub days_gain: f64,
    pub days_gain_pct: f64,
    pub pct_of_portfolio: f64,
    /// Epoch ms the lot was acquired (0 if E*TRADE doesn't report it, e.g. some
    /// averaged multi-lot positions). Drives the "Age" column on the Portfolio tab.
    pub date_acquired_ms: i64,
}

/// Cash + total value for an account from the Account Balance API. Distinct from
/// positions: the Portfolio tab pairs this with the holdings to show total assets.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountBalance {
    /// Net settled cash in the account.
    pub cash: f64,
    /// Cash available for investment (the cash component of buying power).
    pub cash_available_for_investment: f64,
    /// E*TRADE's own computed total account value (holdings + cash), used as a
    /// cross-check against the client-side total assets figure.
    pub total_account_value: f64,
}

// ── Quotes ─────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Quote {
    pub symbol: String,
    pub last_price: f64,
    pub change_close: f64,
    pub change_close_percentage: f64,
    pub company_name: String,
    /// Unix ms the quote was taken (server time if provided, else now).
    pub time_ms: i64,
}

// ── Watchlists ─────────────────────────────────────────────────────────────
//
// Local only. E*TRADE's API has no watchlist resource, so these are the user's
// own lists, persisted in the app DB and priced with the quote endpoint.

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchlistEntry {
    pub symbol: String,
    /// Unix ms the symbol was added to the list.
    pub added_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Watchlist {
    pub name: String,
    pub symbols: Vec<WatchlistEntry>,
}
