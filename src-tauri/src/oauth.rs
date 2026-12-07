//! OAuth 1.0a request signing + E*TRADE's 3-legged authorization flow.
//!
//! E*TRADE only supports HMAC-SHA1 signatures and an out-of-band (`oob`)
//! callback: the user authorizes in a browser, E*TRADE shows a short
//! verification code, and the user pastes it back into the app. The flow is:
//!
//!   1. get_request_token  → GET /oauth/request_token   (signed with consumer creds)
//!   2. user visits  https://us.etrade.com/e/t/etws/authorize?key=..&token=..
//!   3. get_access_token   → GET /oauth/access_token    (signed + oauth_verifier)
//!
//! From then on every API request is signed with the consumer creds + the
//! access token/secret via `authorization_header`.

use anyhow::{anyhow, Result};
use hmac::{Hmac, Mac};
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use sha1::Sha1;
use std::collections::BTreeMap;
use std::time::Duration;

type HmacSha1 = Hmac<Sha1>;

/// RFC 3986 unreserved characters are the ONLY ones left un-escaped by OAuth
/// percent-encoding: A-Z a-z 0-9 and `-` `.` `_` `~`. `NON_ALPHANUMERIC`
/// escapes those four too, so we remove them from the set.
const OAUTH_ENCODE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

pub fn pct(s: &str) -> String {
    utf8_percent_encode(s, OAUTH_ENCODE).to_string()
}

fn nonce() -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    (0..32)
        .map(|_| {
            let c = rng.gen_range(0..62u8);
            match c {
                0..=9 => (b'0' + c) as char,
                10..=35 => (b'a' + c - 10) as char,
                _ => (b'A' + c - 36) as char,
            }
        })
        .collect()
}

fn timestamp() -> String {
    chrono::Utc::now().timestamp().to_string()
}

/// Compute the OAuth 1.0a HMAC-SHA1 signature for a request.
///
/// `oauth_params` are the protocol params (consumer key, nonce, timestamp, …)
/// plus any `oauth_token`/`oauth_verifier`. `extra` are non-OAuth query params
/// that must also participate in the signature (E*TRADE's auth calls have none,
/// but API calls like transactions do).
fn signature(
    method: &str,
    base_url: &str,
    oauth_params: &BTreeMap<String, String>,
    extra: &BTreeMap<String, String>,
    consumer_secret: &str,
    token_secret: &str,
) -> String {
    // Merge all params, percent-encode keys+values, sort by encoded key, join.
    let mut encoded: Vec<(String, String)> = oauth_params
        .iter()
        .chain(extra.iter())
        .map(|(k, v)| (pct(k), pct(v)))
        .collect();
    encoded.sort();
    let param_string = encoded
        .iter()
        .map(|(k, v)| format!("{}={}", k, v))
        .collect::<Vec<_>>()
        .join("&");

    let base = format!(
        "{}&{}&{}",
        method.to_uppercase(),
        pct(base_url),
        pct(&param_string)
    );
    let signing_key = format!("{}&{}", pct(consumer_secret), pct(token_secret));

    let mut mac = HmacSha1::new_from_slice(signing_key.as_bytes())
        .expect("HMAC accepts keys of any size");
    mac.update(base.as_bytes());
    base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        mac.finalize().into_bytes(),
    )
}

/// Build the standard set of oauth_* protocol params for a request.
fn base_oauth_params(consumer_key: &str) -> BTreeMap<String, String> {
    let mut p = BTreeMap::new();
    p.insert("oauth_consumer_key".into(), consumer_key.to_string());
    p.insert("oauth_nonce".into(), nonce());
    p.insert("oauth_signature_method".into(), "HMAC-SHA1".into());
    p.insert("oauth_timestamp".into(), timestamp());
    p.insert("oauth_version".into(), "1.0".into());
    p
}

/// Assemble an `Authorization: OAuth ...` header value from signed params.
fn header_from(oauth_params: &BTreeMap<String, String>, signature: &str) -> String {
    let mut parts: Vec<String> = oauth_params
        .iter()
        .map(|(k, v)| format!("{}=\"{}\"", pct(k), pct(v)))
        .collect();
    parts.push(format!("oauth_signature=\"{}\"", pct(signature)));
    format!("OAuth {}", parts.join(", "))
}

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap()
}

/// Parse an x-www-form-urlencoded OAuth token response into a map.
fn parse_token_response(body: &str) -> BTreeMap<String, String> {
    url::form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect()
}

// ── Public flow ─────────────────────────────────────────────────────────────

pub struct RequestToken {
    pub token: String,
    pub token_secret: String,
}

pub struct AccessToken {
    pub token: String,
    pub token_secret: String,
}

/// Step 1: obtain a temporary request token (valid 5 minutes).
pub async fn get_request_token(
    base: &str,
    consumer_key: &str,
    consumer_secret: &str,
) -> Result<RequestToken> {
    let url = format!("{}/oauth/request_token", base);
    let mut params = base_oauth_params(consumer_key);
    params.insert("oauth_callback".into(), "oob".into());

    let sig = signature(
        "GET",
        &url,
        &params,
        &BTreeMap::new(),
        consumer_secret,
        "",
    );
    let header = header_from(&params, &sig);

    let resp = http()
        .get(&url)
        .header("Authorization", header)
        .send()
        .await?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!("request_token failed {}: {}", status, crate::etrade::readable_body(&body)));
    }
    let parsed = parse_token_response(&body);
    Ok(RequestToken {
        token: parsed
            .get("oauth_token")
            .cloned()
            .ok_or_else(|| anyhow!("no oauth_token in response: {}", body))?,
        token_secret: parsed.get("oauth_token_secret").cloned().unwrap_or_default(),
    })
}

/// Step 2: the URL the user must visit to authorize. E*TRADE's authorize host
/// is the same for sandbox and production.
pub fn authorize_url(consumer_key: &str, request_token: &str) -> String {
    format!(
        "https://us.etrade.com/e/t/etws/authorize?key={}&token={}",
        pct(consumer_key),
        pct(request_token)
    )
}

/// Step 3: exchange the request token + verifier code for an access token.
pub async fn get_access_token(
    base: &str,
    consumer_key: &str,
    consumer_secret: &str,
    request_token: &str,
    request_token_secret: &str,
    verifier: &str,
) -> Result<AccessToken> {
    let url = format!("{}/oauth/access_token", base);
    let mut params = base_oauth_params(consumer_key);
    params.insert("oauth_token".into(), request_token.to_string());
    params.insert("oauth_verifier".into(), verifier.to_string());

    let sig = signature(
        "GET",
        &url,
        &params,
        &BTreeMap::new(),
        consumer_secret,
        request_token_secret,
    );
    let header = header_from(&params, &sig);

    let resp = http()
        .get(&url)
        .header("Authorization", header)
        .send()
        .await?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!("access_token failed {}: {}", status, crate::etrade::readable_body(&body)));
    }
    let parsed = parse_token_response(&body);
    Ok(AccessToken {
        token: parsed
            .get("oauth_token")
            .cloned()
            .ok_or_else(|| anyhow!("no oauth_token in response: {}", body))?,
        token_secret: parsed.get("oauth_token_secret").cloned().unwrap_or_default(),
    })
}

/// Reactivate an access token that went inactive after ~2h of no use. Tokens
/// that expired at midnight US Eastern cannot be renewed — this returns Err and
/// the caller should clear the token and re-authorize.
pub async fn renew_access_token(
    base: &str,
    consumer_key: &str,
    consumer_secret: &str,
    access_token: &str,
    access_secret: &str,
) -> Result<()> {
    let url = format!("{}/oauth/renew_access_token", base);
    let mut params = base_oauth_params(consumer_key);
    params.insert("oauth_token".into(), access_token.to_string());
    let sig = signature("GET", &url, &params, &BTreeMap::new(), consumer_secret, access_secret);
    let header = header_from(&params, &sig);

    let resp = http().get(&url).header("Authorization", header).send().await?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(anyhow!("renew_access_token failed {}: {}", status, crate::etrade::readable_body(&body)));
    }
    Ok(())
}

/// Build a signed `Authorization` header for an authenticated API GET request.
/// `query` holds the request's query parameters (they participate in the
/// signature); pass an empty map if there are none.
pub fn authorization_header(
    method: &str,
    url: &str,
    query: &BTreeMap<String, String>,
    consumer_key: &str,
    consumer_secret: &str,
    access_token: &str,
    access_secret: &str,
) -> String {
    let mut params = base_oauth_params(consumer_key);
    params.insert("oauth_token".into(), access_token.to_string());

    let sig = signature(
        method,
        url,
        &params,
        query,
        consumer_secret,
        access_secret,
    );
    header_from(&params, &sig)
}
