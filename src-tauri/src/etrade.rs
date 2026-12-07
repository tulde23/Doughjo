//! E*TRADE REST client. Every call is signed via `oauth::authorization_header`.
//!
//! Responses are navigated with serde_json::Value rather than rigid structs
//! because E*TRADE is inconsistent about single-element arrays vs bare objects
//! and wraps payloads in *Response envelopes. We extract just the fields the UI
//! needs into the clean structs in `models.rs`.

use crate::models::{Account, Credentials, Quote, Side, Transaction};
use crate::oauth;
use anyhow::{anyhow, Result};
use serde_json::Value;
use std::collections::BTreeMap;
use std::time::Duration;

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap()
}

/// Signed GET returning parsed JSON. `query` participates in the OAuth signature
/// AND is sent as the query string.
async fn signed_get(creds: &Credentials, path: &str, query: &BTreeMap<String, String>) -> Result<Value> {
    let url = format!("{}{}", creds.env.base(), path);
    let header = oauth::authorization_header(
        "GET",
        &url,
        query,
        &creds.consumer_key,
        &creds.consumer_secret,
        &creds.access_token,
        &creds.access_secret,
    );

    let mut req = http()
        .get(&url)
        .header("Authorization", header)
        .header("Accept", "application/json");
    if !query.is_empty() {
        let q: Vec<(&str, &str)> = query.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        req = req.query(&q);
    }

    let resp = req.send().await?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!("E*TRADE {} {}: {}", status, path, readable_body(&body)));
    }
    if body.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&body).map_err(|_| {
        anyhow!("E*TRADE sent an unexpected reply for {}: {}", path, readable_body(&body))
    })
}

/// An E*TRADE response body cut down for an error message. E*TRADE sometimes
/// answers with a whole HTML page (an outage, a block, a login page); show its
/// title or text, not the markup. OAuth errors (`oauth_problem=...`) stay intact
/// so `is_auth_error` still sees them.
pub(crate) fn readable_body(body: &str) -> String {
    const MAX: usize = 200;
    let trimmed = body.trim();
    let lower = trimmed.to_ascii_lowercase();
    let looks_html = lower.starts_with("<!doctype") || lower.contains("<html") || lower.contains("<body");
    let text = if looks_html {
        let title = lower
            .find("<title")
            .and_then(|i| trimmed[i..].find('>').map(|j| i + j + 1))
            .and_then(|start| lower[start..].find("</title").map(|end| &trimmed[start..start + end]))
            .map(collapse_ws)
            .filter(|t| !t.is_empty());
        let mut text = title.unwrap_or_else(|| collapse_ws(&strip_tags(trimmed)));
        if text.is_empty() {
            text = "an error page with no text".into();
        }
        if lower.contains("oauth_problem") {
            text.push_str(" (oauth_problem)");
        }
        format!("E*TRADE returned a web page instead of data: {text}")
    } else {
        collapse_ws(trimmed)
    };
    if text.chars().count() > MAX {
        format!("{}…", text.chars().take(MAX).collect::<String>())
    } else {
        text
    }
}

fn strip_tags(html: &str) -> String {
    // Drop <script>/<style> contents first, then every tag.
    let mut out = String::with_capacity(html.len());
    let lower = html.to_ascii_lowercase();
    let mut i = 0;
    while i < html.len() {
        let rest = &lower[i..];
        if rest.starts_with("<script") || rest.starts_with("<style") {
            let close = if rest.starts_with("<script") { "</script" } else { "</style" };
            match rest.find(close).and_then(|c| rest[c..].find('>').map(|g| c + g + 1)) {
                Some(skip) => i += skip,
                None => break,
            }
        } else if rest.starts_with('<') {
            match rest.find('>') {
                Some(g) => {
                    out.push(' ');
                    i += g + 1;
                }
                None => break,
            }
        } else {
            let ch = html[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod readable_body_tests {
    use super::readable_body;

    #[test]
    fn html_page_becomes_its_title() {
        let page = "<!DOCTYPE html><html><head><title> Access Denied </title><style>p{}</style></head><body><p>x</p></body></html>";
        assert_eq!(readable_body(page), "E*TRADE returned a web page instead of data: Access Denied");
    }

    #[test]
    fn html_without_title_uses_text() {
        let page = "<html><body><script>var a=1;</script><h1>Service&nbsp;unavailable</h1></body></html>";
        assert_eq!(readable_body(page), "E*TRADE returned a web page instead of data: Service unavailable");
    }

    #[test]
    fn oauth_text_is_kept() {
        assert_eq!(readable_body("oauth_problem=token_rejected"), "oauth_problem=token_rejected");
    }
}

/// E*TRADE serializes a one-element collection as a bare object instead of an
/// array. Normalize either shape to a Vec of values.
fn as_array(v: &Value) -> Vec<Value> {
    match v {
        Value::Array(a) => a.clone(),
        Value::Null => vec![],
        other => vec![other.clone()],
    }
}

fn s(v: &Value, key: &str) -> String {
    match &v[key] {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

fn f(v: &Value, key: &str) -> f64 {
    match &v[key] {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.parse().unwrap_or(0.0),
        _ => 0.0,
    }
}

fn i(v: &Value, key: &str) -> i64 {
    match &v[key] {
        Value::Number(n) => n.as_i64().unwrap_or(0),
        Value::String(s) => s.parse().unwrap_or(0),
        _ => 0,
    }
}

// ── Accounts ─────────────────────────────────────────────────────────────────

pub async fn list_accounts(creds: &Credentials) -> Result<Vec<Account>> {
    let json = signed_get(creds, "/v1/accounts/list", &BTreeMap::new()).await?;
    let accounts = &json["AccountListResponse"]["Accounts"]["Account"];
    Ok(as_array(accounts)
        .iter()
        .map(|a| Account {
            account_id: s(a, "accountId"),
            account_id_key: s(a, "accountIdKey"),
            account_type: s(a, "accountType"),
            account_name: s(a, "accountName"),
            account_status: s(a, "accountStatus"),
            institution_type: s(a, "institutionType"),
        })
        .collect())
}

// ── Transactions ─────────────────────────────────────────────────────────────

fn classify_side(transaction_type: &str, description: &str) -> Side {
    let hay = format!("{} {}", transaction_type, description).to_lowercase();
    // Order matters: "sold"/"sell" before "bought"/"buy" so a description that
    // mentions both (rare) doesn't misclassify.
    if hay.contains("sold") || hay.contains("sell") {
        Side::Sell
    } else if hay.contains("bought") || hay.contains("buy") {
        Side::Buy
    } else {
        Side::Other
    }
}

fn parse_transaction(t: &Value) -> Transaction {
    let brokerage = &t["brokerage"];
    let product = &brokerage["product"];

    // transactionType lives at the top level on the list endpoint and inside
    // brokerage on the detail endpoint — prefer whichever is non-empty.
    let mut transaction_type = s(t, "transactionType");
    if transaction_type.is_empty() {
        transaction_type = s(brokerage, "transactionType");
    }
    let description = s(t, "description");
    let symbol = s(product, "symbol");
    let side = classify_side(&transaction_type, &description);

    Transaction {
        transaction_id: s(t, "transactionId"),
        date_ms: i(t, "transactionDate"),
        transaction_type,
        description,
        symbol,
        security_type: s(product, "securityType"),
        side,
        quantity: f(brokerage, "quantity"),
        price: f(brokerage, "price"),
        amount: f(t, "amount"),
        fee: f(brokerage, "fee"),
    }
}

/// List transactions for an account, paging through E*TRADE's `marker`
/// continuation until `moreTransactions` is false. Dates are MMDDYYYY.
pub async fn list_transactions(
    creds: &Credentials,
    account_id_key: &str,
    start_date: Option<&str>,
    end_date: Option<&str>,
) -> Result<Vec<Transaction>> {
    let path = format!("/v1/accounts/{}/transactions", account_id_key);
    let mut out = Vec::new();
    let mut marker: Option<String> = None;

    // Guard against a pathological pagination loop.
    for _ in 0..200 {
        let mut query: BTreeMap<String, String> = BTreeMap::new();
        if let Some(sd) = start_date {
            query.insert("startDate".into(), sd.to_string());
        }
        if let Some(ed) = end_date {
            query.insert("endDate".into(), ed.to_string());
        }
        query.insert("count".into(), "50".into());
        query.insert("sortOrder".into(), "DESC".into());
        if let Some(m) = &marker {
            query.insert("marker".into(), m.clone());
        }

        let json = signed_get(creds, &path, &query).await?;
        let root = if json.get("TransactionListResponse").is_some() {
            &json["TransactionListResponse"]
        } else {
            &json
        };

        for t in as_array(&root["Transaction"]) {
            out.push(parse_transaction(&t));
        }

        let more = root["moreTransactions"].as_bool().unwrap_or(false);
        let next_marker = match &root["marker"] {
            Value::String(s) if !s.is_empty() => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        };
        if !more || next_marker.is_none() || next_marker == marker {
            break;
        }
        marker = next_marker;
    }

    Ok(out)
}

// ── Portfolio ────────────────────────────────────────────────────────────────

pub async fn get_portfolio(creds: &Credentials, account_id_key: &str) -> Result<Vec<crate::models::Position>> {
    use crate::models::Position;
    let path = format!("/v1/accounts/{}/portfolio", account_id_key);
    let mut query = BTreeMap::new();
    query.insert("view".to_string(), "QUICK".to_string());
    query.insert("count".to_string(), "250".to_string());

    let json = signed_get(creds, &path, &query).await?;
    let mut out = Vec::new();
    for acct in as_array(&json["PortfolioResponse"]["AccountPortfolio"]) {
        for p in as_array(&acct["Position"]) {
            let product = &p["Product"];
            let quick = &p["Quick"];
            let quantity = f(&p, "quantity");
            let market_value = f(&p, "marketValue");
            let mut last = f(quick, "lastTrade");
            if last == 0.0 && quantity != 0.0 {
                last = market_value / quantity;
            }
            // Acquisition date isn't in a fixed spot across views; probe the
            // position root and the sub-blocks. Normalize seconds → ms.
            let acquired_raw = {
                let mut v = i(&p, "dateAcquired");
                if v == 0 {
                    v = i(&p["Complete"], "dateAcquired");
                }
                if v == 0 {
                    v = i(quick, "dateAcquired");
                }
                v
            };
            let date_acquired_ms = if acquired_raw > 0 && acquired_raw < 1_000_000_000_000 {
                acquired_raw * 1000
            } else {
                acquired_raw
            };
            out.push(Position {
                symbol: s(product, "symbol"),
                description: s(&p, "symbolDescription"),
                quantity,
                price_paid: f(&p, "pricePaid"),
                last_trade: last,
                market_value,
                total_gain: f(&p, "totalGain"),
                total_gain_pct: f(&p, "totalGainPct"),
                days_gain: f(&p, "daysGain"),
                days_gain_pct: f(&p, "daysGainPct"),
                pct_of_portfolio: f(&p, "pctOfPortfolio"),
                date_acquired_ms,
            });
        }
    }
    Ok(out)
}

// ── Balance ──────────────────────────────────────────────────────────────────

/// Cash and total value for an account. `inst_type` is the account's
/// `institutionType` (e.g. "BROKERAGE") — the Balance API requires it.
pub async fn get_balance(
    creds: &Credentials,
    account_id_key: &str,
    inst_type: &str,
) -> Result<crate::models::AccountBalance> {
    use crate::models::AccountBalance;
    let path = format!("/v1/accounts/{}/balance", account_id_key);
    let mut query = BTreeMap::new();
    let inst = if inst_type.is_empty() { "BROKERAGE" } else { inst_type };
    query.insert("instType".to_string(), inst.to_string());
    query.insert("realTimeNAV".to_string(), "true".to_string());

    let json = signed_get(creds, &path, &query).await?;
    let computed = &json["BalanceResponse"]["Computed"];
    let rtv = &computed["RealTimeValues"];

    // E*TRADE spreads the cash figure across a few fields depending on account
    // type; take the first non-zero in priority order.
    let net_cash = f(computed, "netCash");
    let cash_available = f(computed, "cashAvailableForInvestment");
    let cash_balance = f(computed, "cashBalance");
    let cash = if net_cash != 0.0 {
        net_cash
    } else if cash_available != 0.0 {
        cash_available
    } else {
        cash_balance
    };

    let total_account_value = {
        let v = f(rtv, "totalAccountValue");
        if v != 0.0 { v } else { f(computed, "totalAccountValue") }
    };

    Ok(AccountBalance {
        cash,
        cash_available_for_investment: cash_available,
        total_account_value,
    })
}

// ── Quotes ─────────────────────────────────────────────────────────────────

fn parse_quote(q: &Value, fallback_symbol: &str) -> Quote {
    let all = &q["All"];
    let mf = &q["MutualFund"];
    let product = &q["Product"];
    let dt = i(q, "dateTimeUTC");
    let time_ms = if dt > 0 { dt * 1000 } else { chrono::Utc::now().timestamp_millis() };
    let sym = s(product, "symbol");

    // Equities/ETFs price via All.lastTrade. Mutual funds report 0 there and
    // carry their price as NAV in the MutualFund block; fall back to it.
    let mut last_price = f(all, "lastTrade");
    let mut change_close = f(all, "changeClose");
    let mut change_pct = f(all, "changeClosePercentage");
    if last_price == 0.0 {
        let mut nav = f(mf, "netAssetValue");
        if nav == 0.0 {
            nav = f(mf, "publicOfferPrice");
        }
        if nav == 0.0 {
            nav = f(mf, "previousClose");
        }
        if nav != 0.0 {
            last_price = nav;
            let prev = f(mf, "previousClose");
            if prev != 0.0 {
                change_close = nav - prev;
                change_pct = (change_close / prev) * 100.0;
            }
        }
    }

    let company_name = {
        let c = s(all, "companyName");
        if c.is_empty() {
            s(mf, "companyName")
        } else {
            c
        }
    };

    Quote {
        symbol: if sym.is_empty() { fallback_symbol.to_string() } else { sym },
        last_price,
        change_close,
        change_close_percentage: change_pct,
        company_name,
        time_ms,
    }
}

fn quote_query() -> BTreeMap<String, String> {
    // ALL includes the MutualFund block (NAV) alongside equity fields.
    let mut q = BTreeMap::new();
    q.insert("detailFlag".to_string(), "ALL".to_string());
    q
}

pub async fn get_quote(creds: &Credentials, symbol: &str) -> Result<Quote> {
    let path = format!("/v1/market/quote/{}", symbol);
    let json = signed_get(creds, &path, &quote_query()).await?;
    let data = as_array(&json["QuoteResponse"]["QuoteData"]);
    let q = data
        .first()
        .ok_or_else(|| anyhow!("no quote data for {}", symbol))?;
    Ok(parse_quote(q, symbol))
}

/// Batch quote lookup. E*TRADE accepts up to 25 comma-separated symbols per
/// request, so we chunk and concatenate the results. Unknown/invalid symbols
/// are simply absent from the response.
pub async fn get_quotes(creds: &Credentials, symbols: &[String]) -> Result<Vec<Quote>> {
    let mut out = Vec::new();
    for chunk in symbols.chunks(25) {
        if chunk.is_empty() {
            continue;
        }
        let path = format!("/v1/market/quote/{}", chunk.join(","));
        let json = signed_get(creds, &path, &quote_query()).await?;
        for q in as_array(&json["QuoteResponse"]["QuoteData"]) {
            out.push(parse_quote(&q, ""));
        }
    }
    Ok(out)
}
