//! Memory and CPU of the daemon and of the Chrome it started (browser process + every descendant:
//! renderers, GPU, utility helpers), read with `sysinfo`. The pids come from the CLI `status`
//! (`daemonPid`, `chrome[].pid`); no daemon API was added.
//!
//! CPU is a percentage of one core (like Activity Monitor: 200% = two busy cores). `sysinfo` needs two
//! samples for CPU, so the first reading after the panel opens shows memory only.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

/// Warning thresholds.
pub const WARN_CHROME_BYTES: u64 = 4 * 1024 * 1024 * 1024;
pub const WARN_CHROME_CPU: f32 = 150.0;
/// CPU must stay above the threshold for this many samples in a row (3 s apart).
pub const WARN_CPU_SAMPLES: u32 = 3;

/// One group of processes.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub processes: usize,
    pub memory_bytes: u64,
    /// `None` until a second sample exists.
    pub cpu_percent: Option<f32>,
}

/// What the panel shows.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub daemon: Group,
    pub chrome: Group,
    /// The menu bar app itself and its child processes (Windows: the WebView2 processes; macOS WebKit helpers
    /// are XPC services started by launchd, not children, and are not counted).
    pub app: Group,
    /// `memory`, `cpu` when a threshold is crossed.
    pub warnings: Vec<String>,
}

/// Keeps the `System` between samples (CPU is a difference between two refreshes).
pub struct Sampler {
    sys: System,
    samples: u32,
    cpu_high_run: u32,
}

impl Default for Sampler {
    fn default() -> Self {
        Self::new()
    }
}

impl Sampler {
    pub fn new() -> Self {
        Sampler { sys: System::new(), samples: 0, cpu_high_run: 0 }
    }

    /// Forgets the CPU baseline (the panel was closed: the next reading starts fresh).
    pub fn reset(&mut self) {
        self.samples = 0;
        self.cpu_high_run = 0;
    }

    /// Refreshes all processes (memory + CPU only) and sums the two groups.
    pub fn sample(&mut self, daemon_pid: Option<u32>, chrome_pids: &[u32], app_pid: Option<u32>) -> Usage {
        self.sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_memory().with_cpu());
        self.samples += 1;
        let cpu_ready = self.samples >= 2;
        let parents: Vec<(u32, u32)> = self.sys.processes().iter().filter_map(|(pid, p)| p.parent().map(|pp| (pid.as_u32(), pp.as_u32()))).collect();
        let chrome = descendants_and_self(chrome_pids, &parents);
        // The app's own children, minus anything that is the daemon's or Chrome's (a daemon the app started).
        let engine_tree = descendants_and_self(&daemon_pid.into_iter().collect::<Vec<_>>(), &parents);
        let app: HashSet<u32> = descendants_and_self(&app_pid.into_iter().collect::<Vec<_>>(), &parents)
            .into_iter()
            .filter(|p| !chrome.contains(p) && !engine_tree.contains(p))
            .collect();
        let sum = |pids: &HashSet<u32>| -> Group {
            let mut g = Group::default();
            let mut cpu = 0.0f32;
            for pid in pids {
                if let Some(p) = self.sys.process(Pid::from_u32(*pid)) {
                    g.processes += 1;
                    g.memory_bytes += p.memory();
                    cpu += p.cpu_usage();
                }
            }
            g.cpu_percent = cpu_ready.then_some(cpu);
            g
        };
        let daemon = sum(&daemon_pid.into_iter().collect());
        let chrome = sum(&chrome);
        let app = sum(&app);
        let mut warnings = Vec::new();
        if chrome.memory_bytes >= WARN_CHROME_BYTES {
            warnings.push("memory".to_string());
        }
        match chrome.cpu_percent {
            Some(c) if c >= WARN_CHROME_CPU => self.cpu_high_run += 1,
            _ => self.cpu_high_run = 0,
        }
        if self.cpu_high_run >= WARN_CPU_SAMPLES {
            warnings.push("cpu".to_string());
        }
        Usage { daemon, chrome, app, warnings }
    }
}

/// `roots` and every process below them, from `(pid, parent)` pairs.
pub fn descendants_and_self(roots: &[u32], parents: &[(u32, u32)]) -> HashSet<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (pid, parent) in parents {
        children.entry(*parent).or_default().push(*pid);
    }
    let mut out: HashSet<u32> = HashSet::new();
    let mut stack: Vec<u32> = roots.to_vec();
    while let Some(pid) = stack.pop() {
        if out.insert(pid) {
            if let Some(kids) = children.get(&pid) {
                stack.extend(kids);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tree_walk() {
        let parents = [(2, 1), (3, 2), (4, 2), (5, 9), (6, 3)];
        let got = descendants_and_self(&[1], &parents);
        assert_eq!(got, [1, 2, 3, 4, 6].into_iter().collect());
        assert!(descendants_and_self(&[], &parents).is_empty());
    }

    #[test]
    fn samples_this_process() {
        let mut s = Sampler::new();
        let me = std::process::id();
        let first = s.sample(Some(me), &[], None);
        assert_eq!(first.daemon.processes, 1);
        assert!(first.daemon.memory_bytes > 0);
        assert_eq!(first.daemon.cpu_percent, None, "CPU needs two samples");
        std::thread::sleep(std::time::Duration::from_millis(250));
        assert!(s.sample(Some(me), &[], None).daemon.cpu_percent.is_some());
    }
}
