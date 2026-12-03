//! Window previews for the panel: while the panel is
//! open, a small picture of each task window's front tab, refreshed every few seconds.
//!
//! Capture goes only through the host API's thumbnail streams (`screencast.start` with `fps` < 2), which the
//! daemon serves as one plain `Page.captureScreenshot` per period on its own internal CDP session: no focus,
//! visibility or viewport emulation, nothing brought to the front (see the host API). Frames stay in
//! memory and go straight to the panel.
//!
//! Privacy: only windows the agent works in are captured (`createdBy` = agent, `ownership` = agent, front
//! tab one of the Space's tabs). Windows the person opened, took over or was handed (their turn: often a
//! sign-in) get no new pictures; the panel blurs the last picture taken while the agent had it.
//!
//! One host API connection per open panel, used strictly request → answer from one thread (so the same
//! code runs over a Unix socket and a Windows named pipe, which cannot be read and written at once from
//! two threads): screen frames that arrive meanwhile are kept by the connection and picked up after each
//! answer. A cheap `hostapi.hello` every second collects them; Space list and streams are refreshed every
//! 4 s. Closing the connection (panel hidden) stops its streams on the daemon side.
//!
//! Thumbnail streams come at the page's real size (the host
//! applies no `maxWidth` below 2 fps), so each picture is shrunk here to the panel's size before it crosses to
//! the web view; "Window pictures: Off" opens no stream at all; a JS dialog in a captured window is passed on
//! (`dialog.opened`) so the row can say a dialog is waiting.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::ipc;

/// Seconds between pictures of one window (host API thumbnail period).
pub const PERIOD_S: f64 = 4.0;
const QUALITY: u64 = 45;
/// Widest picture sent to the panel: the 300 px hover picture at 2x, the row shows it at 112 px.
pub const MAX_WIDTH: u32 = 600;
const OUT_QUALITY: u8 = 70;

/// Shrinks a JPEG to at most [`MAX_WIDTH`] wide (aspect kept). Also says whether the window is taller than wide
/// (the panel fits those whole instead of cropping the top). A picture that cannot be read is passed on as is.
pub fn shrink(jpeg: &[u8]) -> (Vec<u8>, bool) {
    let Ok(img) = image::load_from_memory_with_format(jpeg, image::ImageFormat::Jpeg) else {
        return (jpeg.to_vec(), false);
    };
    let tall = img.height() > img.width();
    if img.width() <= MAX_WIDTH {
        return (jpeg.to_vec(), tall);
    }
    let small = img.thumbnail(MAX_WIDTH, u32::MAX).to_rgb8();
    let mut out = Vec::new();
    match image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, OUT_QUALITY).encode_image(&small) {
        Ok(()) => (out, tall),
        Err(_) => (jpeg.to_vec(), tall),
    }
}

/// Whether a Space may be captured (see the module comment).
pub fn capturable(space: &Value) -> bool {
    let s = |k: &str| space.get(k).and_then(Value::as_str).unwrap_or_default();
    if s("createdBy") != "agent" || s("ownership") != "agent" {
        return false;
    }
    let front = space.get("realActiveTargetId").or_else(|| space.get("activeTargetId")).and_then(Value::as_str).unwrap_or_default();
    space.get("tabs").and_then(Value::as_array).map(|t| t.iter().any(|tab| tab.get("targetId").and_then(Value::as_str) == Some(front))).unwrap_or(false)
}

/// Splits a binary screen frame: `[u32 LE header length][header JSON][JPEG]`.
pub fn split_frame(payload: &[u8]) -> Option<(Value, &[u8])> {
    if payload.len() < 4 {
        return None;
    }
    let n = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
    if payload.len() < 4 + n {
        return None;
    }
    let header = serde_json::from_slice(&payload[4..4 + n]).ok()?;
    Some((header, &payload[4 + n..]))
}

/// Standard base64 (the panel shows the JPEG as a data: URL).
pub fn base64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

/// Runs previews while `open()` stays true. Returns when the panel is hidden or the daemon goes away.
pub fn run(app: &AppHandle, server: &str, open: impl Fn() -> bool) -> Result<(), String> {
    let (mut conn, _) = ipc::Conn::open(server, "hostapi", Duration::from_secs(5)).map_err(|e| e.to_string())?;
    conn.keep_frames();
    conn.keep_events(&["dialog.opened"]);
    // Notifications (dialogs) only come after a subscription; an older daemon without it still gives pictures.
    let _ = conn.call("spaces.subscribe", json!({}));
    let debug = std::env::var("WWT_MENUBAR_DEBUG").as_deref() == Ok("1");
    let mut streams: HashMap<String, u64> = HashMap::new(); // stream id → space id
    let mut last_list = Instant::now() - Duration::from_secs(60);
    while open() {
        if last_list.elapsed() >= Duration::from_secs_f64(PERIOD_S) {
            last_list = Instant::now();
            let res = conn.call("spaces.list", json!({})).map_err(|e| e.to_string())?;
            let spaces = res.get("spaces").and_then(Value::as_array).cloned().unwrap_or_default();
            let _ = app.emit("spaces", &spaces);
            // "Window pictures: Off" in the panel: no stream at all (and the open ones stop).
            let off = crate::daemon::pictures_off();
            let want: HashSet<u64> = if off { HashSet::new() } else { spaces.iter().filter(|s| capturable(s)).filter_map(|s| s.get("id").and_then(Value::as_u64)).collect() };
            for (sid, space) in streams.clone() {
                if !want.contains(&space) {
                    let _ = conn.call("screencast.stop", json!({ "streamId": sid }));
                    streams.remove(&sid);
                }
            }
            for space in want {
                if streams.values().any(|s| *s == space) {
                    continue;
                }
                let params = json!({ "spaceId": space, "maxWidth": 400, "maxHeight": 300, "format": "jpeg", "quality": QUALITY, "fps": 1.0 / PERIOD_S });
                // A Space that just closed answers with an error: try again with the next list.
                if let Ok(r) = conn.call("screencast.start", params) {
                    if let Some(sid) = r.get("streamId").and_then(Value::as_str) {
                        streams.insert(sid.to_string(), space);
                    }
                }
            }
        } else {
            conn.call("hostapi.hello", json!({})).map_err(|e| e.to_string())?;
        }
        // Newest picture per Space; every frame is acknowledged (flow control), shown or not.
        let mut newest: HashMap<u64, (Value, Vec<u8>)> = HashMap::new();
        let mut acks = Vec::new();
        for payload in conn.take_frames() {
            let Some((h, jpeg)) = split_frame(&payload) else { continue };
            let sid = h.get("streamId").and_then(Value::as_str).unwrap_or_default().to_string();
            acks.push(json!({ "streamId": sid, "seq": h.get("seq").and_then(Value::as_u64).unwrap_or(0) }));
            if let Some(space) = streams.get(&sid) {
                newest.insert(*space, (h.clone(), jpeg.to_vec()));
            }
        }
        for ack in acks {
            let _ = conn.call("screencast.ack", ack);
        }
        for (space, (h, jpeg)) in newest {
            let (small, tall) = shrink(&jpeg);
            if debug {
                eprintln!("preview frame space={space} bytes={} sent={}", jpeg.len(), small.len());
            }
            let _ = app.emit("preview", json!({ "spaceId": space, "ts": h.get("ts"), "tall": tall, "jpeg": base64(&small) }));
        }
        for ev in conn.take_events() {
            if let Some(space) = ev.pointer("/params/spaceId").and_then(Value::as_u64) {
                let _ = app.emit("preview-dialog", json!({ "spaceId": space }));
            }
        }
        // About one second between rounds, checking often whether the panel is still open.
        for _ in 0..5 {
            if !open() {
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc4648() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn frame_split() {
        let h = br#"{"streamId":"s1","seq":2}"#;
        let mut p = (h.len() as u32).to_le_bytes().to_vec();
        p.extend_from_slice(h);
        p.extend_from_slice(&[0xff, 0xd8]);
        let (head, jpeg) = split_frame(&p).unwrap();
        assert_eq!(head["seq"], 2);
        assert_eq!(jpeg, &[0xff, 0xd8]);
        assert!(split_frame(&p[..6]).is_none());
    }

    #[test]
    fn pictures_are_shrunk_to_the_panel_size() {
        let mut big = Vec::new();
        let img = image::RgbImage::from_pixel(1280, 800, image::Rgb([200, 210, 220]));
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut big, 45).encode_image(&img).unwrap();
        let (small, tall) = shrink(&big);
        let out = image::load_from_memory(&small).unwrap();
        assert_eq!((out.width(), out.height()), (MAX_WIDTH, 375));
        assert!(!tall);
        let mut narrow = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut narrow, 45).encode_image(&image::RgbImage::new(400, 700)).unwrap();
        let (same, tall) = shrink(&narrow);
        assert_eq!(same, narrow, "small pictures pass unchanged");
        assert!(tall);
        assert_eq!(shrink(b"not a jpeg").0, b"not a jpeg".to_vec());
    }

    #[test]
    fn only_agent_windows_are_captured() {
        let tabs = json!([{ "targetId": "t1" }]);
        let agent = json!({ "createdBy": "agent", "ownership": "agent", "realActiveTargetId": "t1", "tabs": tabs });
        assert!(capturable(&agent));
        for (k, v) in [("ownership", "user"), ("ownership", "agentDelegatedToUser"), ("createdBy", "user"), ("realActiveTargetId", "t9")] {
            let mut s = agent.clone();
            s[k] = json!(v);
            assert!(!capturable(&s), "{k}={v}");
        }
    }
}
