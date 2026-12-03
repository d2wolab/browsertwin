//! The tray app's own log, `<data>/logs/menubar.log` (macOS and Windows alike). Once the tray app
//! was gone without a trace (no reboot, no crash report, no test that quit it, the daemon still running; another
//! app's WebView2 stopped at the same time). Without a log the cause could not be told. Now it records:
//!   - start: version, pid, the program's path (the home folder written as `~`), and whether the run before ended
//!     without an exit line (killed, crashed, power lost);
//!   - exit and its reason (menu quit, update restart, the web view's process failure, a signal);
//!   - a Rust panic (message and place, never the data it was handling);
//!   - a web view's process that failed (WebView2 ProcessFailed, macOS WebContent ended) and what was done.
//! No URLs, page text, profile names or user names are written. The file is kept under [`MAX_BYTES`]; when it is
//! full it becomes `menubar.log.1` (that one `.2`), so at most three files.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Size at which the file is rotated.
pub const MAX_BYTES: u64 = 512 * 1024;
/// Old files kept next to it (`menubar.log.1` … `.N`).
const KEEP: usize = 2;

static FILE: Mutex<Option<PathBuf>> = Mutex::new(None);
/// Why the app is ending, set right before it asks the event loop to exit (read by the `Exit` event).
static REASON: Mutex<Option<String>> = Mutex::new(None);

/// `<data>/logs/menubar.log`.
pub fn file() -> PathBuf {
    crate::paths::logs_dir().join("menubar.log")
}

/// Opens the log (creates the folder), notes how the previous run ended, writes the start line and installs the
/// panic hook and (Unix) the signal lines. Never fails: without a writable folder nothing is logged.
pub fn init() {
    let path = file();
    let _ = fs::create_dir_all(path.parent().unwrap_or(Path::new(".")));
    if let Some(prev) = unfinished_run(&fs::read_to_string(&path).unwrap_or_default()) {
        *FILE.lock().unwrap() = Some(path.clone());
        line(&format!("previous run (pid {prev}) ended without an exit line: killed, crashed or the computer stopped"));
    }
    *FILE.lock().unwrap() = Some(path);
    let exe = std::env::current_exe().map(|p| redact_home(&p.display().to_string(), &crate::paths::home().display().to_string())).unwrap_or_default();
    line(&format!("start version={} os={} exe={}", env!("CARGO_PKG_VERSION"), std::env::consts::OS, exe));
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let place = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let msg = info.payload().downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| info.payload().downcast_ref::<String>().cloned()).unwrap_or_default();
        let thread = std::thread::current().name().unwrap_or("?").to_string();
        line(&format!("panic thread={thread} at {place}: {}", one_line(&msg, 300)));
        prev_hook(info);
    }));
    #[cfg(unix)]
    signals::install(&file());
}

/// Writes one line (`<UTC time> pid=<pid> <text>`), rotating first when the file is full.
pub fn line(text: &str) {
    let Some(path) = FILE.lock().ok().and_then(|f| f.clone()) else { return };
    rotate(&path, MAX_BYTES, KEEP);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{} pid={} {}", utc_now(), std::process::id(), one_line(text, 1000));
    }
}

/// Notes why the app is about to end; the exit line written by [`exiting`] carries it.
pub fn set_reason(reason: &str) {
    *REASON.lock().unwrap() = Some(reason.to_string());
}

/// The exit line (from the event loop's `Exit` event): the reason set before, else the event loop simply ended.
pub fn exiting(code: Option<i32>) {
    let reason = REASON.lock().ok().and_then(|r| r.clone()).unwrap_or_else(|| "event loop ended (system shutdown or sign-out, or the window system closed the app)".into());
    line(&format!("exit code={} reason={reason}", code.map(|c| c.to_string()).unwrap_or_else(|| "-".into())));
}

/// What happened to a web view's process and what the app did (`kind` and `action` are fixed words, `label` the
/// window's label: `panel` or `bar-…`).
pub fn web_process(label: &str, kind: &str, action: &str) {
    line(&format!("webview process failed window={label} kind={kind} action={action}"));
}

/// The pid of the last run in `log` when its last line is not an exit line (and not this kind of note).
pub fn unfinished_run(log: &str) -> Option<u32> {
    let last = log.lines().rev().find(|l| !l.trim().is_empty())?;
    if last.contains(" exit code=") || last.contains(" signal ") {
        return None;
    }
    let pid = last.split_whitespace().find_map(|w| w.strip_prefix("pid="))?;
    pid.parse().ok()
}

/// `path` grown to `max` bytes or more: `.1` → `.2` …, the file → `.1` (the oldest is dropped).
pub fn rotate(path: &Path, max: u64, keep: usize) {
    let Ok(meta) = fs::metadata(path) else { return };
    if meta.len() < max || keep == 0 {
        return;
    }
    let nth = |n: usize| PathBuf::from(format!("{}.{n}", path.display()));
    let _ = fs::remove_file(nth(keep));
    for n in (1..keep).rev() {
        let _ = fs::rename(nth(n), nth(n + 1));
    }
    let _ = fs::rename(path, nth(1));
}

/// `text` with the home folder written as `~` (no user name in the log).
pub fn redact_home(text: &str, home: &str) -> String {
    let home = home.trim_end_matches(['/', '\\']);
    if home.len() < 2 {
        return text.to_string();
    }
    // Windows paths do not care about case
    let lower = text.to_lowercase();
    let h = home.to_lowercase();
    match lower.find(&h) {
        Some(i) if text.is_char_boundary(i) && text.is_char_boundary(i + home.len()) => format!("{}~{}", &text[..i], &text[i + home.len()..]),
        _ => text.to_string(),
    }
}

/// One line of at most `max` characters.
fn one_line(s: &str, max: usize) -> String {
    let flat: String = s.chars().map(|c| if c == '\n' || c == '\r' { ' ' } else { c }).collect();
    if flat.chars().count() > max {
        flat.chars().take(max).collect::<String>() + "…"
    } else {
        flat
    }
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub fn utc_now() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    utc(d.as_secs(), d.subsec_millis())
}

/// [`utc_now`] for a given time (tests).
pub fn utc(secs: u64, millis: u32) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // civil from days (H. Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// Unix: SIGTERM, SIGINT, SIGHUP end the app without any Rust code running; a line is written first (with a file
/// opened beforehand and `write`, which a signal handler may call), then the signal does what it did before.
#[cfg(unix)]
mod signals {
    use std::os::fd::IntoRawFd;
    use std::path::Path;
    use std::sync::atomic::{AtomicI32, Ordering};

    static FD: AtomicI32 = AtomicI32::new(-1);

    pub fn install(path: &Path) {
        let Ok(f) = std::fs::OpenOptions::new().create(true).append(true).open(path) else { return };
        FD.store(f.into_raw_fd(), Ordering::SeqCst);
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            unsafe {
                libc::signal(sig, on_signal as *const () as libc::sighandler_t);
            }
        }
    }

    extern "C" fn on_signal(sig: libc::c_int) {
        let mut buf = [0u8; 64];
        let n = super::signal_line(sig, unsafe { libc::getpid() } as u32, &mut buf);
        let fd = FD.load(Ordering::SeqCst);
        unsafe {
            if fd >= 0 {
                libc::write(fd, buf.as_ptr().cast(), n);
            }
            libc::signal(sig, libc::SIG_DFL);
            libc::raise(sig);
        }
    }
}

/// `"- pid=<pid> signal <n>\n"` into `buf` without allocating or reading the clock (signal handler; the time is
/// written as `-`); returns the length. Unix only (Windows has no such signals; the tests run everywhere).
#[cfg(any(unix, test))]
pub fn signal_line(sig: i32, pid: u32, buf: &mut [u8; 64]) -> usize {
    struct W<'a> {
        buf: &'a mut [u8; 64],
        n: usize,
    }
    impl W<'_> {
        fn put(&mut self, b: &[u8]) {
            for &c in b {
                if self.n < self.buf.len() {
                    self.buf[self.n] = c;
                    self.n += 1;
                }
            }
        }
        fn num(&mut self, mut v: u64) {
            let mut digits = [0u8; 20];
            let mut i = digits.len();
            loop {
                i -= 1;
                digits[i] = b'0' + (v % 10) as u8;
                v /= 10;
                if v == 0 {
                    break;
                }
            }
            self.put(&digits[i..]);
        }
    }
    let mut w = W { buf, n: 0 };
    w.put(b"- pid=");
    w.num(u64::from(pid));
    w.put(b" signal ");
    w.num(u64::from(sig.unsigned_abs()));
    w.put(b"\n");
    w.n
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_time_is_utc_in_iso_form() {
        assert_eq!(utc(0, 0), "1970-01-01T00:00:00.000Z");
        // 22:50:45 KST = 13:50:45 UTC
        assert_eq!(utc(1_796_046_645, 7), "2026-11-30T13:50:45.007Z");
        assert_eq!(utc(951_782_400, 0), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn a_run_without_an_exit_line_is_noticed() {
        let ok = "2026-11-30T13:00:00.000Z pid=10 start version=x\n2026-11-30T13:10:00.000Z pid=10 exit code=0 reason=menu quit\n";
        assert_eq!(unfinished_run(ok), None);
        let killed = "2026-11-30T13:00:00.000Z pid=11 start version=x\n2026-11-30T13:01:00.000Z pid=11 webview process failed window=panel kind=render action=reload\n";
        assert_eq!(unfinished_run(killed), Some(11));
        assert_eq!(unfinished_run("- pid=12 signal 15\n"), None, "a signal line is an end");
        assert_eq!(unfinished_run(""), None);
    }

    #[test]
    fn the_signal_line_needs_no_allocation_and_reads_as_an_end() {
        let mut buf = [0u8; 64];
        let n = signal_line(15, 4321, &mut buf);
        assert_eq!(std::str::from_utf8(&buf[..n]).unwrap(), "- pid=4321 signal 15\n");
        assert_eq!(unfinished_run(std::str::from_utf8(&buf[..n]).unwrap()), None);
    }

    #[test]
    fn the_home_folder_is_never_written() {
        assert_eq!(redact_home("C:\\Users\\Kim\\AppData\\Local\\Programs\\BrowserTwin\\current\\menubar\\wwt-lite-menubar.exe", "C:\\Users\\kim"), "~\\AppData\\Local\\Programs\\BrowserTwin\\current\\menubar\\wwt-lite-menubar.exe");
        assert_eq!(redact_home("/Users/kim/Library/Application Support/BrowserTwin/current/menubar/x", "/Users/kim/"), "~/Library/Application Support/BrowserTwin/current/menubar/x");
        assert_eq!(redact_home("/opt/x", "/Users/kim"), "/opt/x");
    }

    #[test]
    fn a_full_log_is_rotated_and_at_most_three_files_are_kept() {
        let dir = std::env::temp_dir().join(format!("menubar-log-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("menubar.log");
        for round in 0..4 {
            fs::write(&p, vec![b'a' + round; 20]).unwrap();
            rotate(&p, 10, 2);
        }
        assert!(!p.exists(), "rotated away");
        assert_eq!(fs::read(dir.join("menubar.log.1")).unwrap(), vec![b'd'; 20]);
        assert_eq!(fs::read(dir.join("menubar.log.2")).unwrap(), vec![b'c'; 20]);
        assert!(!dir.join("menubar.log.3").exists());
        fs::write(&p, b"small").unwrap();
        rotate(&p, 10, 2);
        assert!(p.exists(), "under the limit: kept");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_line_stays_one_line() {
        assert_eq!(one_line("a\nb\rc", 10), "a b c");
        assert_eq!(one_line("abcdef", 3), "abc…");
    }
}
