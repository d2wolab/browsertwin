//! How the floating bar shows the talk. An option for now: the default stays the message card until the person has tried it.
//!
//! - `style`: `card` (the message card) or `overlay` (the vanishing chat: lines right on the page above the bar,
//!   gone after a while) or `off` (no message area).
//! - `ground`: 0..100, how dark the lines' plain see-through bands are (100 = the card's 88 %). Default 30.
//! - `fade`: `off` (lines stay) · `short` · `normal` · `long`.
//! - `hover`: the pointer on the lines makes them darker (+40) and shows the recent ones again.
//! - `confirm`, `popups`, `waiting` (off by default): the engine's question before a risky step (ghost approval)
//!   answered on the bar, the one line about closed pop-ups, "go to that window".
//!
//! An app that embeds the engine sets them with environment variables (they win over the saved choice and the panel
//! shows them as fixed): `WWT_BAR_CHAT`, `WWT_BAR_CHAT_GROUND`, `WWT_BAR_CHAT_FADE`, `WWT_BAR_CHAT_HOVER`,
//! `WWT_BAR_CONFIRM`, `WWT_BAR_POPUPS`, `WWT_BAR_WAITING` (`1`/`0`). The person's choice is in the app settings file (`menubar-settings.json`).

use serde_json::{json, Map, Value};

use crate::{daemon, paths};

/// (saved key, environment variable, allowed values; the first is the default). `ground` is a number 0..100.
const KEYS: &[(&str, &str, &[&str])] = &[
    ("barChat", "WWT_BAR_CHAT", &["card", "overlay", "off"]),
    ("barChatGround", "WWT_BAR_CHAT_GROUND", &[]),
    ("barChatFade", "WWT_BAR_CHAT_FADE", &["normal", "off", "short", "long"]),
    ("barChatHover", "WWT_BAR_CHAT_HOVER", &["1", "0"]),
    // approval options first, off until the person has tried them:
    // the engine's confirmation before a risky step answered on the bar, the closed pop-ups line, "go to that window"
    ("barConfirm", "WWT_BAR_CONFIRM", &["0", "1"]),
    ("barPopups", "WWT_BAR_POPUPS", &["0", "1"]),
    ("barWaiting", "WWT_BAR_WAITING", &["0", "1"]),
];
pub const GROUND_DEFAULT: u8 = 30;

fn ground_of(v: &Value) -> Option<u8> {
    match v {
        Value::Number(n) => n.as_f64().filter(|f| (0.0..=100.0).contains(f)).map(|f| f.round() as u8),
        Value::String(s) => s.trim().parse::<f64>().ok().filter(|f| (0.0..=100.0).contains(f)).map(|f| f.round() as u8),
        _ => None,
    }
}

fn text_of(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(if *b { "1" } else { "0" }.into()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// What the bar screens and the panel read: the values in use, and the keys an environment variable fixes.
pub fn resolve_from(saved: &Map<String, Value>, env: impl Fn(&str) -> Option<String>) -> Value {
    let mut out = Map::new();
    let mut locked = Vec::new();
    for (key, var, allowed) in KEYS {
        let from_env = env(var).filter(|v| !v.trim().is_empty());
        let pick = |v: &Value| -> Option<Value> {
            if allowed.is_empty() {
                ground_of(v).map(|g| json!(g))
            } else {
                text_of(v).filter(|t| allowed.contains(&t.as_str())).map(Value::String)
            }
        };
        let env_val = from_env.as_ref().and_then(|v| pick(&Value::String(v.clone())));
        if env_val.is_some() {
            locked.push(*key);
        }
        let val = env_val.or_else(|| saved.get(*key).and_then(pick)).unwrap_or_else(|| if allowed.is_empty() { json!(GROUND_DEFAULT) } else { json!(allowed[0]) });
        out.insert(key.to_string(), val);
    }
    json!({ "style": out["barChat"], "ground": out["barChatGround"], "fade": out["barChatFade"], "hover": out["barChatHover"] == "1",
        "confirm": out["barConfirm"] == "1", "popups": out["barPopups"] == "1", "waiting": out["barWaiting"] == "1", "locked": locked })
}

/// The engine options that go with the person's bar choices, for the daemon the app starts (the engine reads
/// `WWT_BAR_CONFIRM` / `_POPUPS` / `_WAITING`; a bar switch alone would show nothing). Only those turned on; a daemon
/// already running keeps what it started with.
pub fn engine_env_from(v: &Value) -> Vec<(&'static str, &'static str)> {
    [("confirm", "WWT_BAR_CONFIRM"), ("popups", "WWT_BAR_POPUPS"), ("waiting", "WWT_BAR_WAITING")]
        .into_iter()
        .filter(|(k, _)| v[*k] == json!(true))
        .map(|(_, var)| (var, "1"))
        .collect()
}

pub fn engine_env() -> Vec<(&'static str, &'static str)> {
    engine_env_from(&resolve())
}

pub fn resolve() -> Value {
    resolve_from(&daemon::read_app_settings(), |k| std::env::var(k).ok())
}

/// Saves one choice (`value` null = back to the default). Unknown keys or values are refused.
pub fn write(key: &str, value: &Value) -> Result<Value, String> {
    let (_, _, allowed) = KEYS.iter().find(|(k, _, _)| *k == key).ok_or("unknown-key")?;
    let mut map = daemon::read_app_settings();
    if value.is_null() {
        map.remove(key);
    } else if allowed.is_empty() {
        map.insert(key.to_string(), json!(ground_of(value).ok_or("bad-value")?));
    } else {
        let t = text_of(value).filter(|t| allowed.contains(&t.as_str())).ok_or("bad-value")?;
        map.insert(key.to_string(), Value::String(t));
    }
    let file = paths::app_settings_file();
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&Value::Object(map)).unwrap_or_default() + "\n").map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &file).map_err(|e| e.to_string())?;
    Ok(resolve())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_saved_and_env() {
        let none = |_: &str| None;
        let v = resolve_from(&Map::new(), none);
        assert_eq!(v["style"], "card");
        assert_eq!(v["ground"], 30);
        assert_eq!(v["fade"], "normal");
        assert_eq!(v["hover"], true);
        assert_eq!(v["locked"], json!([]));
        assert_eq!((v["confirm"].as_bool(), v["popups"].as_bool(), v["waiting"].as_bool()), (Some(false), Some(false), Some(false)), "the approval options are off until chosen");
        let mut saved = Map::new();
        saved.insert("barChat".into(), json!("overlay"));
        saved.insert("barChatGround".into(), json!(55));
        saved.insert("barChatFade".into(), json!("nonsense"));
        saved.insert("barChatHover".into(), json!(false));
        let v = resolve_from(&saved, none);
        assert_eq!((v["style"].as_str(), v["ground"].as_u64(), v["fade"].as_str(), v["hover"].as_bool()), (Some("overlay"), Some(55), Some("normal"), Some(false)));
        // an embedding app's environment wins and is reported as fixed
        let env = |k: &str| match k {
            "WWT_BAR_CHAT" => Some("off".to_string()),
            "WWT_BAR_CHAT_GROUND" => Some("120".to_string()),
            "WWT_BAR_CONFIRM" => Some("1".to_string()),
            _ => None,
        };
        let v = resolve_from(&saved, env);
        assert_eq!(v["style"], "off");
        assert_eq!(v["ground"], 55, "an out-of-range value is ignored");
        assert_eq!(v["locked"], json!(["barChat", "barConfirm"]));
        assert_eq!(v["confirm"], true);
        assert_eq!(engine_env_from(&v), vec![("WWT_BAR_CONFIRM", "1")], "the engine gets only what is on");
        assert!(engine_env_from(&resolve_from(&Map::new(), none)).is_empty());
    }
}
