//! Hands-free E*TRADE authorization in a hidden webview.
//!
//! Loads the OAuth authorize URL in an invisible window, signs in with the
//! Keylo-supplied login, clicks "Accept", and reads the verification code off
//! the final page. Nothing is shown unless E*TRADE asks for something the
//! script doesn't recognise (a new security challenge, a failed login, a
//! changed page): then the window is revealed so the user can finish by hand,
//! and the code is still captured automatically.
//!
//! How the page talks back without giving remote pages Tauri IPC: the injected
//! script navigates to `https://doughjo.invalid/signal?...`, which
//! `on_navigation` intercepts and cancels. The auth window is deliberately NOT
//! in any capability, so E*TRADE's pages can't invoke commands.

use crate::keylo;
use std::time::{Duration, Instant};
use tauri::{
    webview::PageLoadEvent, AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tokio::sync::mpsc;

const LABEL: &str = "etrade-auth";
const SIGNAL_HOST: &str = "doughjo.invalid";
/// Overall budget, including any time the user spends in the revealed window.
const TOTAL_TIMEOUT: Duration = Duration::from_secs(300);
/// While hidden, reveal the window if nothing useful happens for this long.
const HIDDEN_WATCHDOG: Duration = Duration::from_secs(45);
pub const STATUS_EVENT: &str = "auto-auth-status";

enum Signal {
    /// An E*TRADE page finished loading (resets the hidden watchdog).
    Progress,
    Code(String),
    Otp,
    Stuck(String),
    Closed,
}

fn parse_signal(url: &Url) -> Option<Signal> {
    let q: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
    match q.get("kind").map(String::as_str) {
        Some("code") => q
            .get("v")
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .map(Signal::Code),
        Some("otp") => Some(Signal::Otp),
        Some("stuck") => Some(Signal::Stuck(q.get("where").cloned().unwrap_or_default())),
        _ => None,
    }
}

/// Only ever inject the login into genuine E*TRADE pages over HTTPS.
fn is_etrade(url: &Url) -> bool {
    url.scheme() == "https"
        && url
            .host_str()
            .is_some_and(|h| h == "etrade.com" || h.ends_with(".etrade.com"))
}

/// `login` None = manual mode: the user has the window, so the script only
/// clicks Accept and captures the code (no form filling, no "stuck" signals,
/// which would reload the page under them).
fn build_script(login: Option<&keylo::WebLogin>, code: Option<&str>) -> String {
    let user = serde_json::to_string(login.map(|l| l.username.as_str()).unwrap_or("")).unwrap_or_default();
    let pass = serde_json::to_string(login.map(|l| l.password.as_str()).unwrap_or("")).unwrap_or_default();
    let manual = login.is_none();
    let code = serde_json::to_string(if manual { "" } else { code.unwrap_or("") }).unwrap_or_default();
    format!(
        "(function(){{const U={user},P={pass},C={code},H={host:?},MANUAL={manual};\n{body}\n}})();",
        host = SIGNAL_HOST,
        body = SCRIPT_BODY
    )
}

/// Page-side automation. Polls the DOM because E*TRADE renders client-side.
/// Signals go out only for terminal states (code / otp / stuck), never right
/// after a click, so a signal can't cancel a form submission in flight.
const SCRIPT_BODY: &str = r#"
const host = location.hostname;
if (!(host === 'etrade.com' || host.endsWith('.etrade.com'))) return;
if (window.__evAuto) return; window.__evAuto = true;

const send = (q) => { location.href = 'https://' + H + '/signal?' + q; };
const visible = (el) => !!el && !el.disabled && el.getClientRects().length > 0;
const setVal = (el, v) => {
  const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  el.focus(); d.set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
const buttons = () => [...document.querySelectorAll(
  'button, input[type=submit], input[type=button], a[role=button]')].filter(visible);
const clickText = (re) => {
  const b = buttons().find(e => re.test((e.innerText || e.value || '').trim()));
  if (b) { b.click(); return true; }
  return false;
};
const inputs = () => [...document.querySelectorAll('input')].filter(visible);
const text = () => (document.body && document.body.innerText) || '';

// Time of our last click/submit: pause ticks a few seconds so a page that
// updates in place (no reload) gets picked up again afterwards.
let actedAt = 0, idle = 0;
const act = () => { actedAt = Date.now(); idle = 0; };

window.__evFillOtp = (code) => {
  const el = inputs().find(i => i.type !== 'hidden' && i.type !== 'password' && !i.value &&
    (i.autocomplete === 'one-time-code' || /otp|code|token|security|verif/i.test(i.name + ' ' + i.id)));
  if (!el) { send('kind=stuck&where=otp-field'); return; }
  setVal(el, code);
  act();
  setTimeout(() => {
    if (!clickText(/^(verify|continue|submit|log ?on|log ?in|sign ?in|next)$/i) && el.form) el.form.requestSubmit();
  }, 300);
};

const tick = () => {
  if (Date.now() - actedAt < 6000) return;  // let the action we took land
  const manual = MANUAL || window.__evManual;
  const all = inputs();
  const pw = all.find(i => i.type === 'password');

  // 1. Sign-in form (left to the user in manual mode).
  if (pw && manual) return;
  if (pw) {
    if (sessionStorage.getItem('__evTried')) {
      // Say why, for the trace: E*TRADE's own error text (never a field value).
      const err = [...document.querySelectorAll('[role=alert], [class*=error i], [class*=alert i]')]
        .map(e => (e.innerText || '').trim()).find(t => t.length > 0) || '';
      send('kind=stuck&where=login-failed&msg=' + encodeURIComponent(err.slice(0, 160)));
      return;
    }
    const user = all.find(i => /^(user|userid|user_id|username|login)$/i.test(i.name || i.id))
      || all.find(i => i.autocomplete === 'username')
      || all.find(i => (i.type === 'text' || i.type === 'email') && i !== pw);
    if (!user) return;
    // With an authenticator (C = the current code from Keylo): a separate
    // security-code field if the form has one; ticking a "security code/ID"
    // box first if that's what reveals it; else the code goes straight after
    // the password, which is how E*TRADE's logon takes it.
    const codeField = C && all.find(i => i !== user && i !== pw && i.type !== 'hidden' && i.type !== 'checkbox' &&
      !i.value && /otp|code|token|security|vip/i.test(i.name + ' ' + i.id));
    if (C && !codeField && !window.__evCbTried) {
      const cb = [...document.querySelectorAll('input[type=checkbox]')].find(c =>
        /security|token|vip/i.test(((c.labels && c.labels[0] && c.labels[0].innerText) || '') + ' ' + c.name + ' ' + c.id));
      window.__evCbTried = true;
      if (cb && !cb.checked) { cb.click(); return; }  // next tick looks again
    }
    sessionStorage.setItem('__evTried', '1');
    setVal(user, U);
    if (C && codeField) { setVal(pw, P); setVal(codeField, C); }
    else setVal(pw, C ? P + C : P);
    act();
    setTimeout(() => {
      if (!clickText(/^(log ?on|log ?in|sign ?in)$/i) && pw.form) pw.form.requestSubmit();
    }, 300);
    return;
  }

  // 2. Verification code shown after "Accept": a pre-filled code field.
  if (/code/i.test(text())) {
    const shown = all.find(i => i.type !== 'hidden' && /^[A-Za-z0-9]{4,12}$/.test((i.value || '').trim()));
    if (shown) { act(); send('kind=code&v=' + encodeURIComponent(shown.value.trim())); return; }
  }

  // 3. Two-factor challenge: an empty code field.
  const otp = all.find(i => i.type !== 'hidden' && !i.value &&
    (i.autocomplete === 'one-time-code' || /otp|code|token|security|verif/i.test(i.name + ' ' + i.id)));
  // An authenticator / Security ID code comes from Keylo (`keylo otp`), even if
  // the page also offers "text me a code instead".
  const authApp = /authenticator|security id|\bvip\b|credential/i.test(text());
  // A texted/called code can't come from Keylo: hand the window to the user.
  const sms = /text message|\bsms\b|phone (number )?ending|we('ve| have)? sent|call me|send (the |a )?code/i.test(text());
  if (otp && manual) return;
  if (otp && authApp) { act(); send('kind=otp'); return; }
  if (otp && sms) { act(); send('kind=stuck&where=sms'); return; }
  if (otp && /code|verif|security/i.test(text())) { act(); send('kind=otp'); return; }

  // 4. Authorize the app.
  if (clickText(/^accept$/i)) { act(); return; }

  if (!manual && ++idle > 40) send('kind=stuck&where=' + encodeURIComponent(location.pathname));  // ~20s
};
setInterval(tick, 500);
tick();
"#;

/// Sign-in trace at `{data dir}/Doughjo/auth.log`, for when it doesn't work:
/// page host+path (no query: it carries the request token), signal kinds,
/// Keylo errors. Never a credential, code or verifier.
fn trace(msg: &str) {
    use std::io::Write;
    let path = crate::storage::app_data_dir().join("auth.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{} {msg}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"));
    }
}

fn status(app: &AppHandle, msg: &str) {
    trace(&format!("status: {msg}"));
    let _ = app.emit(STATUS_EVENT, msg);
}

fn reveal(app: &AppHandle, w: &WebviewWindow, manual: &std::sync::atomic::AtomicBool, why: &str) {
    status(app, &format!("E*TRADE needs your input ({why}): finish in the sign-in window."));
    // Stop automating: this page's script switches now, later pages load in manual mode.
    manual.store(true, std::sync::atomic::Ordering::SeqCst);
    let _ = w.eval("window.__evManual = true");
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
}

/// Run the authorize URL in a hidden window and return the verification code.
pub async fn capture_verifier(
    app: &AppHandle,
    authorize_url: &str,
    login: keylo::WebLogin,
    login_code: Option<String>,
    keylo_secret: &str,
) -> Result<String, String> {
    if let Some(old) = app.get_webview_window(LABEL) {
        let _ = old.destroy();
    }

    trace("---- sign-in started");
    let url: Url = authorize_url.parse().map_err(|e| format!("bad authorize URL: {e}"))?;
    let (tx, mut rx) = mpsc::unbounded_channel::<Signal>();
    trace(if login_code.is_some() { "login: with security code" } else { "login: password only" });
    let script = build_script(Some(&login), login_code.as_deref());
    let manual_script = build_script(None, None);
    drop(login);
    // Set once the window is handed to the user: later pages get the manual script.
    let manual = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let page_manual = manual.clone();

    let nav_tx = tx.clone();
    let page_tx = tx.clone();
    let page_app = app.clone();
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .title("E*TRADE sign-in")
        .inner_size(960.0, 780.0)
        .center()
        .visible(false)
        .on_navigation(move |u| {
            if u.host_str() == Some(SIGNAL_HOST) {
                let kind = u.query_pairs().find(|(k, _)| k == "kind").map(|(_, v)| v.into_owned());
                let where_ = u.query_pairs().find(|(k, _)| k == "where").map(|(_, v)| v.into_owned());
                let msg = u.query_pairs().find(|(k, _)| k == "msg").map(|(_, v)| v.into_owned());
                trace(&format!(
                    "signal: {} {} {}",
                    kind.unwrap_or_default(),
                    where_.unwrap_or_default(),
                    msg.unwrap_or_default()
                ));
                if let Some(s) = parse_signal(u) {
                    let _ = nav_tx.send(s);
                }
                return false;
            }
            true
        })
        .on_page_load(move |w, p| {
            if p.event() == PageLoadEvent::Finished {
                let u = p.url();
                trace(&format!("page: {}{}", u.host_str().unwrap_or("?"), u.path()));
            }
            if p.event() == PageLoadEvent::Finished && is_etrade(p.url()) {
                let _ = page_tx.send(Signal::Progress);
                status(&page_app, "Signing in to E*TRADE…");
                let m = page_manual.load(std::sync::atomic::Ordering::SeqCst);
                let _ = w.eval(if m { &manual_script } else { &script });
            }
        })
        .build()
        .map_err(|e| format!("couldn't open the sign-in window: {e}"))?;

    let close_tx = tx.clone();
    window.on_window_event(move |e| {
        if matches!(e, WindowEvent::Destroyed) {
            let _ = close_tx.send(Signal::Closed);
        }
    });
    drop(tx);

    let deadline = Instant::now() + TOTAL_TIMEOUT;
    let mut shown = false;
    let mut otp_tried = false;

    let result = loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break Err("Timed out waiting for E*TRADE authorization.".to_string());
        }
        let wait = if shown { left } else { left.min(HIDDEN_WATCHDOG) };
        match tokio::time::timeout(wait, rx.recv()).await {
            Ok(Some(Signal::Progress)) => {}
            Ok(Some(Signal::Code(code))) => break Ok(code),
            Ok(Some(Signal::Otp)) => {
                if otp_tried {
                    shown = true;
                    reveal(app, &window, &manual, "security code rejected");
                    continue;
                }
                otp_tried = true;
                status(app, "Getting your security code from Keylo…");
                let name = keylo_secret.to_string();
                match tokio::task::spawn_blocking(move || keylo::read_otp(&name)).await {
                    Ok(Ok(code)) => {
                        let _ = window.eval(&format!(
                            "window.__evFillOtp && window.__evFillOtp({})",
                            serde_json::to_string(&code).unwrap_or_default()
                        ));
                    }
                    Ok(Err(e)) => {
                        trace(&format!("keylo otp failed: {e}"));
                        shown = true;
                        reveal(app, &window, &manual, "security code");
                    }
                    Err(_) => {
                        shown = true;
                        reveal(app, &window, &manual, "security code");
                    }
                }
            }
            Ok(Some(Signal::Stuck(where_))) => {
                if !shown {
                    shown = true;
                    let why = match where_.as_str() {
                        "login-failed" => "sign-in didn't go through",
                        "sms" => "enter the code E*TRADE texted you",
                        _ => "unrecognised page",
                    };
                    reveal(app, &window, &manual, why);
                }
            }
            Ok(Some(Signal::Closed)) | Ok(None) => {
                break Err("The E*TRADE sign-in window was closed before authorization finished.".into())
            }
            Err(_) => {
                if shown {
                    break Err("Timed out waiting for E*TRADE authorization.".into());
                }
                shown = true;
                reveal(app, &window, &manual, "taking too long");
            }
        }
    };

    trace(match &result {
        Ok(_) => "result: verifier captured",
        Err(_) => "result: failed",
    });
    if let Err(e) = &result {
        trace(&format!("error: {e}"));
    }
    let _ = window.destroy();
    result
}
