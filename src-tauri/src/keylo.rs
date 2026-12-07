//! Reads the E*TRADE web login from Keylo (the user's secrets vault) by shelling
//! out to the `keylo` CLI. Nothing here is stored: the values live only for the
//! duration of one sign-in.
//!
//! `keylo get` asks the user to approve the read (Windows Hello) the first time
//! in a Keylo session, so these calls block — run them on `spawn_blocking`.

use std::path::PathBuf;
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// Default Keylo secret holding the E*TRADE web login (a `login` type secret
/// with username, password and optionally a one-time-code setup key).
pub const DEFAULT_LOGIN_SECRET: &str = "ETrade/etrade-login";

/// Default Keylo secret holding the E*TRADE API consumer key/secret (an
/// `api_key` secret: key_id = consumer key, secret = consumer secret).
pub const DEFAULT_API_SECRET: &str = "ETrade/etrade-api-key";
const API_ENDPOINT: &str = "https://api.etrade.com";

#[derive(Clone)]
pub struct WebLogin {
    pub username: String,
    pub password: String,
}

/// The `keylo` executable: PATH first (a GUI app may have a stale PATH), then
/// the per-user install location.
fn keylo_exe() -> PathBuf {
    // Started by `keylo launch`: use the very keylo that started it, whose key this
    // process holds, rather than whichever one PATH finds first.
    if started_by_keylo_launch() {
        if let Some(p) = std::env::var_os("KEYLO_EXE").map(PathBuf::from).filter(|p| p.is_file()) {
            return p;
        }
    }
    #[cfg(windows)]
    {
        let on_path = std::env::var_os("PATH")
            .map(|p| std::env::split_paths(&p).any(|d| d.join("keylo.exe").is_file()))
            .unwrap_or(false);
        if !on_path {
            if let Some(local) = dirs::data_local_dir() {
                let p = local.join("Keylo").join("keylo.exe");
                if p.is_file() {
                    return p;
                }
            }
        }
    }
    PathBuf::from("keylo")
}

fn run(args: &[&str]) -> Result<String, String> {
    run_with_input(args, None)
}

/// Run keylo; `stdin` (if any) is piped in, which is how `keylo set` takes a
/// secret value without it appearing on the command line.
fn run_with_input(args: &[&str], stdin: Option<&str>) -> Result<String, String> {
    use std::io::Write;
    use std::process::Stdio;
    let mut cmd = Command::new(keylo_exe());
    cmd.args(args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() });
    // No console window flashing up from a windowed app.
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Couldn't run Keylo ({e}). Is Keylo installed?"))?;
    if let (Some(input), Some(mut pipe)) = (stdin, child.stdin.take()) {
        pipe.write_all(input.as_bytes()).map_err(|e| format!("Keylo: {e}"))?;
        // dropping `pipe` closes stdin so keylo sees end of input
    }
    let out = child.wait_with_output().map_err(|e| format!("Keylo: {e}"))?;
    if !out.status.success() {
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if msg.is_empty() {
            format!("Keylo exited with {}", out.status)
        } else {
            format!("Keylo: {msg}")
        });
    }
    String::from_utf8(out.stdout).map_err(|_| "Keylo returned non-UTF-8 output".to_string())
}

/// `field: value` lines from `keylo get NAME --both` (one read, one approval).
fn read_fields(name: &str) -> Result<std::collections::HashMap<String, String>, String> {
    let out = run(&["get", name, "--both"])?;
    Ok(out
        .lines()
        .filter_map(|l| l.split_once(": "))
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect())
}

/// Username + password of the login secret `name`, in one read (one approval).
pub fn read_login(name: &str) -> Result<WebLogin, String> {
    read_login_and_otp(name).map(|(login, _)| login)
}

/// The login, and whether it has an authenticator (a `totp` field) set up, from
/// one read.
pub fn read_login_and_otp(name: &str) -> Result<(WebLogin, bool), String> {
    let mut f = read_fields(name)?;
    let has_otp = f.get("totp").is_some_and(|v| !v.trim().is_empty());
    let username = f.remove("username");
    let password = f.remove("password");
    let password = password
        .filter(|p| !p.is_empty())
        .ok_or_else(|| format!("Keylo secret '{name}' has no password (it should be a login)."))?;
    let username = match username.filter(|u| !u.is_empty()) {
        Some(u) => u,
        None => run(&["get", name, "--field", "username"])?.trim().to_string(),
    };
    if username.is_empty() {
        return Err(format!("Keylo secret '{name}' has no username."));
    }
    Ok((WebLogin { username, password }, has_otp))
}

/// The login's current two-factor code, if Keylo holds its setup key.
pub fn read_otp(name: &str) -> Result<String, String> {
    let code = run(&["otp", name])?.trim().to_string();
    if code.is_empty() || !code.chars().all(|c| c.is_ascii_digit()) {
        return Err("Keylo returned no one-time code".into());
    }
    Ok(code)
}

#[derive(Clone)]
pub struct ApiKeys {
    pub consumer_key: String,
    pub consumer_secret: String,
}

/// Ok(None) when Keylo has no secret by that name (as opposed to Keylo being
/// unavailable or the user declining the approval, which are errors).
pub fn read_api_keys(name: &str) -> Result<Option<ApiKeys>, String> {
    let mut f = match read_fields(name) {
        Ok(f) => f,
        Err(e) if e.contains("No secret named") => return Ok(None),
        Err(e) => return Err(e),
    };
    let mut consumer_key = f.remove("key_id").unwrap_or_default();
    if consumer_key.is_empty() {
        consumer_key = run(&["get", name, "--field", "key_id"]).unwrap_or_default().trim().to_string();
    }
    let consumer_secret = f.remove("secret").unwrap_or_default();
    if consumer_key.is_empty() || consumer_secret.is_empty() {
        return Err(format!(
            "Keylo secret '{name}' needs both a key ID (consumer key) and a secret (consumer secret)."
        ));
    }
    Ok(Some(ApiKeys { consumer_key, consumer_secret }))
}

/// Create or replace the API-key secret. The consumer secret goes over stdin;
/// the consumer key (sent in clear in every OAuth header anyway) is an argument.
pub fn write_api_keys(name: &str, keys: &ApiKeys) -> Result<(), String> {
    let category = name.rsplit_once('/').map(|(c, _)| c).unwrap_or("ETrade");
    let key_field = format!("key_id={}", keys.consumer_key);
    let endpoint = format!("endpoint={API_ENDPOINT}");
    run_with_input(
        &[
            "set", name, "--type", "api_key", "--category", category,
            "--field", &key_field, "--field", &endpoint,
        ],
        Some(&keys.consumer_secret),
    )?;
    Ok(())
}

/// Environment variables `keylo run` fills when the app is launched through
/// Keylo (see scripts/launch-with-keylo.ps1). `keylo run` is a "use", which can
/// ride Keylo's session unlock, so launching this way costs at most one Windows
/// Hello prompt, versus one per `keylo get` (every reveal asks afresh).
pub const ENV_CONSUMER_KEY: &str = "ETRADE_CONSUMER_KEY";
pub const ENV_CONSUMER_SECRET: &str = "ETRADE_CONSUMER_SECRET";
pub const ENV_USERNAME: &str = "ETRADE_USERNAME";
pub const ENV_PASSWORD: &str = "ETRADE_PASSWORD";

/// Take the secrets `keylo run` passed in, and remove them from this process's
/// environment so nothing the app starts later (keylo, WebView2) inherits them.
/// Call first thing in main, before any thread or child process exists.
pub fn take_from_env() -> (Option<ApiKeys>, Option<WebLogin>) {
    fn take(name: &str) -> Option<String> {
        let v = std::env::var(name).ok();
        std::env::remove_var(name);
        v.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
    }
    let (ck, cs, user, pass) = (
        take(ENV_CONSUMER_KEY),
        take(ENV_CONSUMER_SECRET),
        take(ENV_USERNAME),
        take(ENV_PASSWORD),
    );
    let api = match (ck, cs) {
        (Some(consumer_key), Some(consumer_secret)) => Some(ApiKeys { consumer_key, consumer_secret }),
        _ => None,
    };
    let login = match (user, pass) {
        (Some(username), Some(password)) => Some(WebLogin { username, password }),
        _ => None,
    };
    (api, login)
}

/// Whether Keylo started this app as one of its Apps (`keylo launch`, or a
/// shortcut Keylo rewrote). Then this process already holds a key for this run
/// (KEYLO_ACCESS_KEY) that lets `keylo get` and `keylo otp` read the secrets the
/// app was given, so it must not restart itself under `keylo run`: that
/// restart is what made a launch from a rewritten shortcut exit at once.
fn started_by_keylo_launch() -> bool {
    std::env::var_os("KEYLO_APP").is_some_and(|v| !v.is_empty())
}

/// Argument marking a start that came through `keylo run` (stops a relaunch loop).
pub const VIA_KEYLO_ARG: &str = "--via-keylo";

/// How `keylo run` should name this program: the bare name when PATH finds this
/// very exe (the installer puts its folder there), else the full path. Keylo only
/// hands a secret limited with `--allow-command doughjo` to a program found on
/// PATH by name.
fn program_for_keylo(me: &std::path::Path) -> String {
    let me_canon = std::fs::canonicalize(me).ok();
    if let (Some(stem), Some(path)) = (me.file_stem(), std::env::var_os("PATH")) {
        let file = me.file_name().unwrap_or_default();
        for dir in std::env::split_paths(&path) {
            let cand = dir.join(file);
            if cand.is_file() && std::fs::canonicalize(&cand).ok() == me_canon {
                return stem.to_string_lossy().into_owned();
            }
        }
    }
    me.to_string_lossy().into_owned()
}

/// Release builds started directly (Start menu, desktop shortcut, restart after
/// an update): run this program again under `keylo run`, so it gets its API keys
/// and login with at most one Windows Hello prompt, and exit with its code.
/// Returns (and the app starts normally, falling back to `keylo get`) when
/// Keylo isn't installed, or refuses or is declined.
pub fn relaunch_through_keylo(have_secrets: bool) {
    if cfg!(debug_assertions) || have_secrets || std::env::args().any(|a| a == VIA_KEYLO_ARG) || started_by_keylo_launch() {
        return;
    }
    let Ok(me) = std::env::current_exe() else { return };
    let program = program_for_keylo(&me);
    let api_key = format!("{ENV_CONSUMER_KEY}={DEFAULT_API_SECRET}:key_id");
    let api_secret = format!("{ENV_CONSUMER_SECRET}={DEFAULT_API_SECRET}:secret");
    let user = format!("{ENV_USERNAME}={DEFAULT_LOGIN_SECRET}:username");
    let pass = format!("{ENV_PASSWORD}={DEFAULT_LOGIN_SECRET}:password");
    let mut cmd = Command::new(keylo_exe());
    cmd.args([
        "run", "--env", &api_key, "--env", &api_secret, "--env", &user, "--env", &pass,
        "--", &program, VIA_KEYLO_ARG,
    ]);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let started = std::time::Instant::now();
    match cmd.status() {
        Ok(s) if s.success() => std::process::exit(0),
        // Ran a while: that was the app itself (now closed), not keylo refusing.
        Ok(s) if started.elapsed() > std::time::Duration::from_secs(120) => {
            std::process::exit(s.code().unwrap_or(1))
        }
        _ => {}
    }
}
