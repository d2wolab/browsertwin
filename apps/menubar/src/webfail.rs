//! A web view whose process failed (the tray app was once gone while another app's WebView2 stopped at the
//! same moment). The tray icon itself is native; the panel and the bars are web views. What is done, and logged
//! ([`crate::log::web_process`]):
//!   - Windows (WebView2 `ProcessFailed`): the page's renderer ended or hangs → that web view reloads. The WebView2
//!     browser process ended → every web view of the app is dead and cannot be reloaded: the app starts itself again
//!     (a new process gets a new WebView2) and quits, at most [`MAX_RESTARTS`] times in a row; after that it keeps
//!     running with the tray icon (quit and start BrowserTwin, or it starts at the next login). Other kinds (a
//!     frame, the GPU or a helper process) are restarted by WebView2 itself: only logged.
//!   - macOS (WKWebView WebContent process ended): the web view reloads (what Tauri does when no hook is set).

// the decisions are Windows-only in the app; tested everywhere
#![cfg_attr(not(windows), allow(dead_code))]

/// Restarts in a row after a WebView2 browser process failure (counted in [`RESTARTS_ENV`]).
pub const MAX_RESTARTS: u32 = 3;
/// Set on the restarted app: how many restarts came before it.
pub const RESTARTS_ENV: &str = "WWT_MENUBAR_RESTARTS";

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Action {
    Reload,
    Restart,
    LogOnly,
}

/// The word logged for a WebView2 `COREWEBVIEW2_PROCESS_FAILED_KIND` and what to do about it.
pub fn for_kind(kind: i32) -> (&'static str, Action) {
    match kind {
        0 => ("browser-process-exited", Action::Restart),
        1 => ("render-process-exited", Action::Reload),
        2 => ("render-process-unresponsive", Action::Reload),
        3 => ("frame-render-process-exited", Action::LogOnly),
        4 => ("utility-process-exited", Action::LogOnly),
        5 => ("sandbox-helper-process-exited", Action::LogOnly),
        6 => ("gpu-process-exited", Action::LogOnly),
        7 => ("ppapi-plugin-process-exited", Action::LogOnly),
        8 => ("ppapi-broker-process-exited", Action::LogOnly),
        _ => ("unknown-process-exited", Action::LogOnly),
    }
}

/// Whether one more restart is allowed after `done` restarts in a row.
pub fn may_restart(done: u32) -> bool {
    done < MAX_RESTARTS
}

/// Restarts so far (from [`RESTARTS_ENV`]).
pub fn restarts_so_far() -> u32 {
    std::env::var(RESTARTS_ENV).ok().and_then(|v| v.parse().ok()).unwrap_or(0)
}

/// macOS: the WebContent process of `webview` ended.
#[cfg(target_os = "macos")]
pub fn on_web_content_terminated<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    let ok = webview.reload().is_ok();
    crate::log::web_process(webview.label(), "webcontent-process-terminated", if ok { "reload" } else { "reload-failed" });
}

/// Windows: watch the WebView2 of `webview` for process failures (once per WebView2; called on every page load).
#[cfg(windows)]
pub fn watch<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    use std::collections::HashSet;
    use std::sync::Mutex;
    use tauri::Manager;
    static WATCHED: Mutex<Option<HashSet<usize>>> = Mutex::new(None);
    let label = webview.label().to_string();
    let app = webview.app_handle().clone();
    let _ = webview.with_webview(move |pw| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2, COREWEBVIEW2_PROCESS_FAILED_KIND};
        use webview2_com::ProcessFailedEventHandler;
        let Ok(core) = pw.controller().CoreWebView2() else { return };
        // a COM interface is one pointer: the same WebView2 after a reload or navigation is not watched twice
        let key: usize = std::mem::transmute_copy::<ICoreWebView2, usize>(&core);
        {
            let mut w = WATCHED.lock().unwrap();
            if !w.get_or_insert_with(HashSet::new).insert(key) {
                return;
            }
        }
        let window = label.clone();
        let handler = ProcessFailedEventHandler::create(Box::new(move |sender: Option<ICoreWebView2>, args| {
            let label = &window;
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            if let Some(a) = args {
                let _ = a.ProcessFailedKind(&mut kind);
            }
            let (word, action) = for_kind(kind.0);
            match action {
                Action::Reload => {
                    let ok = sender.map(|s| s.Reload().is_ok()).unwrap_or(false);
                    crate::log::web_process(label, word, if ok { "reload" } else { "reload-failed" });
                }
                Action::Restart => {
                    let done = restarts_so_far();
                    if may_restart(done) {
                        crate::log::web_process(label, word, "restart-app");
                        if let Err(e) = crate::relaunch::restart_self(&app, done + 1) {
                            crate::log::line(&format!("restart failed: {e}; the tray icon stays, start BrowserTwin again"));
                        }
                    } else {
                        crate::log::web_process(label, word, "no-restart-limit-reached");
                    }
                }
                Action::LogOnly => crate::log::web_process(label, word, "none-webview2-recovers"),
            }
            Ok(())
        }));
        let mut token = 0i64;
        if core.add_ProcessFailed(&handler, &mut token).is_err() {
            crate::log::line(&format!("could not watch the web view of window={label} for process failures"));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dead_renderer_reloads_a_dead_webview2_restarts_the_app_and_helpers_are_left_to_webview2() {
        assert_eq!(for_kind(0), ("browser-process-exited", Action::Restart));
        assert_eq!(for_kind(1).1, Action::Reload);
        assert_eq!(for_kind(2).1, Action::Reload);
        for k in [3, 4, 5, 6, 7, 8, 42] {
            assert_eq!(for_kind(k).1, Action::LogOnly, "{k}");
        }
    }

    #[test]
    fn restarts_in_a_row_are_limited() {
        assert!(may_restart(0));
        assert!(may_restart(MAX_RESTARTS - 1));
        assert!(!may_restart(MAX_RESTARTS));
    }
}
