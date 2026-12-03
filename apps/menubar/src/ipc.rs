//! Daemon socket client (the host API): frames, `hello`, the CLI `status` / `shutdown`
//! requests and host API JSON-RPC calls. Blocking I/O; callers run it off the UI thread.

use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

use crate::paths;

const PROTO: &str = "wwt-ipc/1";
const KIND_JSON: u8 = 0x4a;
const KIND_BINARY: u8 = 0x42;
const MAX_FRAME: usize = 65 * 1024 * 1024;
const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Why a call failed.
#[derive(Debug)]
pub enum IpcError {
    /// Nobody listens / no token file: the daemon is not running.
    NotRunning(String),
    /// The daemon answered with an error (`code`, message).
    Daemon(String, String),
    /// Anything else (timeouts, broken frames).
    Other(String),
}

impl std::fmt::Display for IpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            IpcError::NotRunning(m) => write!(f, "not running: {m}"),
            IpcError::Daemon(c, m) => write!(f, "{c}: {m}"),
            IpcError::Other(m) => write!(f, "{m}"),
        }
    }
}

trait Stream: Read + Write + Send {}
impl<T: Read + Write + Send> Stream for T {}

/// One authenticated connection.
pub struct Conn {
    stream: Box<dyn Stream>,
    next_id: u64,
    /// Binary screen frames that arrived while waiting for answers (kept only when `keep_frames`).
    frames: Vec<Vec<u8>>,
    keep_frames: bool,
    /// Host API notifications that arrived while waiting for answers, for the methods in `keep_events`.
    events: Vec<Value>,
    keep_events: &'static [&'static str],
}

#[cfg(unix)]
fn open(path: &Path, timeout: Duration) -> Result<Box<dyn Stream>, IpcError> {
    use std::os::unix::net::UnixStream;
    let s = UnixStream::connect(path).map_err(|e| IpcError::NotRunning(e.to_string()))?;
    s.set_read_timeout(Some(timeout)).ok();
    s.set_write_timeout(Some(timeout)).ok();
    Ok(Box::new(s))
}

#[cfg(windows)]
fn open(path: &Path, _timeout: Duration) -> Result<Box<dyn Stream>, IpcError> {
    // A named pipe opens like a file. Not verified on Windows yet.
    let f = std::fs::OpenOptions::new().read(true).write(true).open(path).map_err(|e| IpcError::NotRunning(e.to_string()))?;
    Ok(Box::new(f))
}

fn io_err(e: std::io::Error) -> IpcError {
    IpcError::Other(e.to_string())
}

impl Conn {
    /// Connects to `server` and says hello as `client` (`cli` or `hostapi`).
    pub fn open(server: &str, client: &str, timeout: Duration) -> Result<(Conn, Value), IpcError> {
        let token = std::fs::read_to_string(paths::token_file(server)).map_err(|e| IpcError::NotRunning(format!("token: {e}")))?;
        let stream = open(&paths::socket_path(server), timeout)?;
        let mut conn = Conn { stream, next_id: 1, frames: Vec::new(), keep_frames: false, events: Vec::new(), keep_events: &[] };
        conn.send(&json!({ "type": "hello", "proto": PROTO, "token": token.trim(), "client": client, "version": VERSION }))?;
        let welcome = conn.recv()?;
        match welcome.get("type").and_then(Value::as_str) {
            Some("welcome") => Ok((conn, welcome)),
            Some("error") => Err(IpcError::Daemon(str_of(&welcome, "code"), str_of(&welcome, "message"))),
            _ => Err(IpcError::Other(format!("unexpected answer to hello: {welcome}"))),
        }
    }

    fn send(&mut self, message: &Value) -> Result<(), IpcError> {
        let payload = serde_json::to_vec(message).map_err(|e| IpcError::Other(e.to_string()))?;
        let mut frame = Vec::with_capacity(5 + payload.len());
        frame.push(KIND_JSON);
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(&payload);
        self.stream.write_all(&frame).map_err(io_err)?;
        self.stream.flush().map_err(io_err)
    }

    /// Keeps binary screen frames that arrive between answers (window previews); see [`Conn::take_frames`].
    pub fn keep_frames(&mut self) {
        self.keep_frames = true;
    }

    /// Keeps host API notifications of these methods (e.g. `dialog.opened`); see [`Conn::take_events`].
    pub fn keep_events(&mut self, methods: &'static [&'static str]) {
        self.keep_events = methods;
    }

    /// The kept notifications received so far, oldest first.
    pub fn take_events(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.events)
    }

    /// The screen frames received so far, oldest first.
    pub fn take_frames(&mut self) -> Vec<Vec<u8>> {
        std::mem::take(&mut self.frames)
    }

    /// Next JSON frame (binary frames are kept or skipped).
    fn recv(&mut self) -> Result<Value, IpcError> {
        loop {
            let mut header = [0u8; 5];
            self.stream.read_exact(&mut header).map_err(io_err)?;
            let len = u32::from_le_bytes([header[1], header[2], header[3], header[4]]) as usize;
            if len > MAX_FRAME {
                return Err(IpcError::Other(format!("frame too large: {len}")));
            }
            let mut payload = vec![0u8; len];
            self.stream.read_exact(&mut payload).map_err(io_err)?;
            match header[0] {
                KIND_JSON => return serde_json::from_slice(&payload).map_err(|e| IpcError::Other(e.to_string())),
                KIND_BINARY => {
                    if self.keep_frames {
                        self.frames.push(payload);
                    }
                    continue;
                }
                k => return Err(IpcError::Other(format!("unknown frame kind 0x{k:02x}"))),
            }
        }
    }

    /// CLI request: waits for the first answer of type `want` (or an `error`).
    pub fn cli_request(&mut self, request: Value, want: &str) -> Result<Value, IpcError> {
        self.send(&request)?;
        loop {
            let msg = self.recv()?;
            match msg.get("type").and_then(Value::as_str) {
                Some(t) if t == want => return Ok(msg),
                Some("error") => return Err(IpcError::Daemon(str_of(&msg, "code"), str_of(&msg, "message"))),
                _ => continue,
            }
        }
    }

    /// Host API JSON-RPC call (connection opened with client `hostapi`).
    pub fn call(&mut self, method: &str, params: Value) -> Result<Value, IpcError> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        loop {
            let msg = self.recv()?;
            if msg.get("id").and_then(Value::as_u64) != Some(id) {
                // notifications: kept only when asked for
                if msg.get("method").and_then(Value::as_str).is_some_and(|m| self.keep_events.contains(&m)) {
                    self.events.push(msg);
                }
                continue;
            }
            if let Some(err) = msg.get("error") {
                return Err(IpcError::Daemon(err.get("code").map(|c| c.to_string()).unwrap_or_default(), str_of(err, "message")));
            }
            return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
        }
    }
}

fn str_of(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

/// CLI `status` (pid, version, Space and run counts, Chrome instances). Never starts the daemon.
pub fn status(server: &str) -> Result<Value, IpcError> {
    let (mut conn, _) = Conn::open(server, "cli", Duration::from_millis(1500))?;
    conn.cli_request(json!({ "type": "status" }), "status")
}

/// CLI `shutdown`. Without `force` the daemon answers `BUSY` while task Spaces are open.
pub fn shutdown(server: &str, force: bool) -> Result<Value, IpcError> {
    let (mut conn, _) = Conn::open(server, "cli", Duration::from_millis(3000))?;
    conn.cli_request(json!({ "type": "shutdown", "force": force }), "status")
}

/// One host API call on a fresh connection.
pub fn hostapi(server: &str, method: &str, params: Value) -> Result<Value, IpcError> {
    hostapi_within(server, method, params, Duration::from_millis(3000))
}

/// Like [`hostapi`] with a longer wait for calls that open a window (`setup.start` may launch Chrome).
pub fn hostapi_within(server: &str, method: &str, params: Value, timeout: Duration) -> Result<Value, IpcError> {
    let (mut conn, _) = Conn::open(server, "hostapi", timeout)?;
    conn.call(method, params)
}

