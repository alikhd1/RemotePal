//! Disk usage analysis: where did the server's disk go?
//!
//! One scan runs `du -akx` on the server and folds its output into a
//! compact summary there (see `diskscan.sh`), so even a disk with
//! millions of files sends back only a few hundred KB. Nothing has to be
//! installed: `du`, `awk`, `sh` and `base64` are on every Linux box.
//!
//! The frontend turns the summary into a treemap, a per-type breakdown
//! and cleanup suggestions. Deleting is a separate, explicit call with
//! guard rails (no system folders, no relative paths), and the canned
//! cleanups (journal vacuum, apt clean, docker prune...) are a fixed list
//! here, never a command string from the frontend.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::ssh::{exec_capture_capped, exec_capture_streaming, SshHandle, SshSessions};

const SCAN_SCRIPT: &str = include_str!("diskscan.sh");
const SCAN_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const SCAN_MAX_BYTES: usize = 16 * 1024 * 1024;

/// scan_id -> cancel signal for scans in flight
#[derive(Default)]
pub struct DiskScans {
    cancels: Mutex<HashMap<String, std::sync::Arc<tokio::sync::Notify>>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SizedPath {
    pub path: String,
    pub kb: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtTotal {
    pub ext: String,
    pub kb: u64,
    pub count: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub kind: String,
    pub path: String,
    pub kb: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsInfo {
    pub total_kb: u64,
    pub used_kb: u64,
    pub avail_kb: u64,
    pub mount: String,
}

/// `disk-scan-progress` event payload. `total_kb` is the filesystem's
/// used space when the scan starts at its mount point (so it covers
/// everything du will count), otherwise 0 = unknown.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress {
    pub scan_id: String,
    pub done_kb: u64,
    pub total_kb: u64,
}

/// Turns the script's streamed stderr into progress numbers. Chunks can
/// split lines, so it keeps the unfinished tail between calls.
pub struct ProgressParser {
    root: String,
    buf: String,
    pub done_kb: u64,
    pub total_kb: u64,
}

impl ProgressParser {
    pub fn new(root: &str) -> Self {
        Self {
            root: root.trim_end_matches('/').to_string(),
            buf: String::new(),
            done_kb: 0,
            total_kb: 0,
        }
    }

    /// Feed a chunk; true when the numbers changed.
    pub fn feed(&mut self, data: &[u8]) -> bool {
        self.buf.push_str(&String::from_utf8_lossy(data));
        let mut changed = false;
        while let Some(nl) = self.buf.find('\n') {
            let line: String = self.buf.drain(..=nl).collect();
            let f: Vec<&str> = line.trim_end().split('\t').collect();
            match f.as_slice() {
                ["P", kb] => {
                    self.done_kb = num(Some(kb));
                    changed = true;
                }
                ["M", _total, used, _avail, mount] => {
                    let mount = mount.trim_end_matches('/');
                    if mount == self.root {
                        self.total_kb = num(Some(used));
                        changed = true;
                    }
                }
                _ => {}
            }
        }
        // a stray line without newline can't grow forever
        if self.buf.len() > 64 * 1024 {
            self.buf.clear();
        }
        changed
    }
}

/// stderr minus the script's own progress lines, for error messages
fn without_progress(stderr: &str) -> String {
    stderr
        .lines()
        .filter(|l| !l.starts_with("P\t") && !l.starts_with("M\t"))
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskScan {
    pub root: String,
    pub fs: Option<FsInfo>,
    pub total_kb: u64,
    pub dirs: Vec<SizedPath>,
    pub files: Vec<SizedPath>,
    pub exts: Vec<ExtTotal>,
    pub candidates: Vec<Candidate>,
    /// folders du could not read (permission denied, vanished...)
    pub errors: u64,
    pub elapsed_ms: u64,
    pub used_sudo: bool,
}

fn num(s: Option<&str>) -> u64 {
    s.and_then(|v| v.trim().parse::<f64>().ok())
        .map(|v| v.max(0.0) as u64)
        .unwrap_or(0)
}

/// Parse the tab-separated summary `diskscan.sh` prints.
pub fn parse_scan(root: &str, out: &str) -> Result<DiskScan, String> {
    let mut scan = DiskScan {
        root: root.to_string(),
        ..Default::default()
    };
    let mut saw_total = false;
    for line in out.lines() {
        let mut it = line.splitn(2, '\t');
        let tag = it.next().unwrap_or("");
        let rest = it.next().unwrap_or("");
        match tag {
            "E" if !rest.contains('\t') => return Err(rest.to_string()),
            "M" => {
                let f: Vec<&str> = rest.splitn(4, '\t').collect();
                if f.len() == 4 {
                    scan.fs = Some(FsInfo {
                        total_kb: num(Some(f[0])),
                        used_kb: num(Some(f[1])),
                        avail_kb: num(Some(f[2])),
                        mount: f[3].to_string(),
                    });
                }
            }
            "T" => {
                scan.total_kb = num(Some(rest));
                saw_total = true;
            }
            "D" | "F" => {
                let mut f = rest.splitn(2, '\t');
                let kb = num(f.next());
                if let Some(path) = f.next() {
                    let e = SizedPath { path: path.to_string(), kb };
                    if tag == "D" {
                        scan.dirs.push(e)
                    } else {
                        scan.files.push(e)
                    }
                }
            }
            "E" => {
                let f: Vec<&str> = rest.splitn(3, '\t').collect();
                if f.len() == 3 {
                    scan.exts.push(ExtTotal {
                        ext: f[0].to_string(),
                        kb: num(Some(f[1])),
                        count: num(Some(f[2])),
                    });
                }
            }
            "S" => {
                let f: Vec<&str> = rest.splitn(3, '\t').collect();
                if f.len() == 3 {
                    scan.candidates.push(Candidate {
                        kind: f[0].to_string(),
                        kb: num(Some(f[1])),
                        path: f[2].to_string(),
                    });
                }
            }
            "X" => scan.errors = num(Some(rest)),
            _ => {}
        }
    }
    if !saw_total {
        return Err("the scan ended without a result".into());
    }
    scan.dirs.sort_by(|a, b| b.kb.cmp(&a.kb));
    scan.files.sort_by(|a, b| b.kb.cmp(&a.kb));
    scan.exts.sort_by(|a, b| b.kb.cmp(&a.kb));
    scan.candidates.sort_by(|a, b| b.kb.cmp(&a.kb));
    Ok(scan)
}

fn session(state: &SshSessions, id: u32) -> Result<std::sync::Arc<SshHandle>, String> {
    state
        .maps
        .handles
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| "no such session".to_string())
}

fn sudo_prefix(sudo: bool) -> &'static str {
    // -n: fail at once instead of waiting on a password prompt nobody sees
    if sudo {
        "sudo -n "
    } else {
        ""
    }
}

/// Explain the usual sudo failure in words, not sudo's own.
fn sudo_hint(stderr: &str) -> String {
    let s = stderr.trim();
    if s.contains("a password is required") || s.contains("a terminal is required") {
        "sudo needs a password on this server, so a root scan can't run from here. \
         Turn off \"as root\", or allow passwordless sudo for this user."
            .into()
    } else {
        s.to_string()
    }
}

/// Scan `path` on the session's server. `scan_id` lets `disk_scan_cancel`
/// stop it; `max_depth` caps how deep folders are reported (the totals
/// still count everything below).
#[tauri::command]
pub async fn disk_scan(
    app: AppHandle,
    state: State<'_, SshSessions>,
    scans: State<'_, DiskScans>,
    id: u32,
    path: String,
    sudo: bool,
    scan_id: String,
    max_depth: Option<u32>,
) -> Result<DiskScan, String> {
    let handle = session(&state, id)?;
    let path = if path.trim().is_empty() { "/".to_string() } else { path };
    if !path.starts_with('/') {
        return Err("use an absolute path, like / or /home".into());
    }
    let tag = format!("rpscan-{}", sanitize_tag(&scan_id));
    // a Windows checkout may have turned the script's line ends into CRLF,
    // which sh on the server would read as part of every command
    let b64 = base64::engine::general_purpose::STANDARD.encode(SCAN_SCRIPT.replace('\r', ""));
    let cmd = format!(
        "echo {b64} | base64 -d | {}sh -s -- {} {} {tag}",
        sudo_prefix(sudo),
        crate::sftp::sh_quote(&path),
        max_depth.unwrap_or(12).min(64),
    );

    let notify = std::sync::Arc::new(tokio::sync::Notify::new());
    scans
        .cancels
        .lock()
        .unwrap()
        .insert(scan_id.clone(), notify.clone());

    let started = Instant::now();
    let mut progress = ProgressParser::new(&path);
    let mut on_stderr = |data: &[u8]| {
        if progress.feed(data) {
            let _ = app.emit(
                "disk-scan-progress",
                ScanProgress {
                    scan_id: scan_id.clone(),
                    done_kb: progress.done_kb,
                    total_kb: progress.total_kb,
                },
            );
        }
    };
    let result = tokio::select! {
        r = exec_capture_streaming(&handle, &cmd, SCAN_TIMEOUT, SCAN_MAX_BYTES, &mut on_stderr) => Some(r),
        _ = notify.notified() => None,
    };
    scans.cancels.lock().unwrap().remove(&scan_id);

    let cap = match result {
        None => {
            // dropping the channel doesn't stop du on the far side, and
            // sh would only act on a signal once du finished. So find the
            // scan's shell by its tag and signal its whole process group
            // (one per exec channel). The [r] keeps pgrep from matching
            // the shell running this very command.
            let pattern = format!("[r]{}", &tag[1..]);
            let inner = format!(
                "for p in $(pgrep -f {}); do g=$(ps -o pgid= -p \"$p\" | tr -d ' '); \
                 [ -n \"$g\" ] && kill -TERM -\"$g\"; done; true",
                crate::sftp::sh_quote(&pattern)
            );
            let kill = format!("{}sh -c {}", sudo_prefix(sudo), crate::sftp::sh_quote(&inner));
            let _ = exec_capture_capped(&handle, &kill, Duration::from_secs(10), 4096).await;
            return Err("cancelled".into());
        }
        Some(r) => r?,
    };

    if cap.truncated {
        return Err("the scan result was too large; scan a smaller folder".into());
    }
    if cap.stdout.trim().is_empty() {
        let msg = sudo_hint(&without_progress(&cap.stderr));
        return Err(if msg.is_empty() {
            format!("the scan failed (exit {})", cap.exit_code)
        } else {
            msg
        });
    }
    let mut scan = parse_scan(&path, &cap.stdout)?;
    scan.elapsed_ms = started.elapsed().as_millis() as u64;
    scan.used_sudo = sudo;
    Ok(scan)
}

fn sanitize_tag(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(40)
        .collect()
}

#[tauri::command]
pub fn disk_scan_cancel(scans: State<'_, DiskScans>, scan_id: String) -> Result<(), String> {
    if let Some(n) = scans.cancels.lock().unwrap().get(&scan_id) {
        n.notify_one();
    }
    Ok(())
}

/// Folders a disk view must never delete wholesale: the OS lives there.
/// Anything *under* /home, /root, /srv, /opt, /tmp, /var/log... is fair
/// game; these trees are not.
const PROTECTED_TREES: &[&str] = &[
    "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/libx32", "/proc",
    "/run", "/sbin", "/snap", "/sys", "/usr", "/var/lib",
];

/// Reject anything but a plain absolute path at least two levels deep
/// outside the OS trees. Returns the reason when refused.
pub fn delete_refusal(path: &str) -> Option<String> {
    if !path.starts_with('/') {
        return Some(format!("{path}: not an absolute path"));
    }
    let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    if parts.iter().any(|p| *p == "." || *p == "..") {
        return Some(format!("{path}: contains . or .."));
    }
    if parts.len() < 2 {
        return Some(format!("{path}: refusing to delete a top-level folder"));
    }
    let norm = format!("/{}", parts.join("/"));
    for t in PROTECTED_TREES {
        if norm == *t || norm.starts_with(&format!("{t}/")) {
            return Some(format!("{path}: part of the operating system ({t})"));
        }
    }
    None
}

/// Delete files or folders (rm -rf) after the user confirmed them.
/// Returns the KB the filesystem reports freed.
#[tauri::command]
pub async fn disk_delete(
    state: State<'_, SshSessions>,
    id: u32,
    paths: Vec<String>,
    sudo: bool,
) -> Result<i64, String> {
    if paths.is_empty() {
        return Ok(0);
    }
    if let Some(why) = paths.iter().find_map(|p| delete_refusal(p)) {
        return Err(why);
    }
    let handle = session(&state, id)?;
    let quoted: Vec<String> = paths.iter().map(|p| crate::sftp::sh_quote(p)).collect();
    let first = crate::sftp::sh_quote(&paths[0]);
    let pre = sudo_prefix(sudo);
    // measure free space on the same filesystem before and after
    let cmd = format!(
        "d=$(dirname -- {first}); a=$(df -kP \"$d\" | awk 'NR==2{{print $4}}'); \
         {pre}rm -rf -- {}; rc=$?; b=$(df -kP \"$d\" | awk 'NR==2{{print $4}}'); \
         echo \"$a $b\"; exit $rc",
        quoted.join(" ")
    );
    let cap = exec_capture_capped(&handle, &cmd, Duration::from_secs(15 * 60), 64 * 1024).await?;
    if cap.exit_code != 0 {
        let msg = sudo_hint(&cap.stderr);
        return Err(if msg.is_empty() {
            format!("rm failed (exit {})", cap.exit_code)
        } else {
            msg.lines().take(6).collect::<Vec<_>>().join("\n")
        });
    }
    Ok(freed(&cap.stdout))
}

fn freed(out: &str) -> i64 {
    let v: Vec<i64> = out
        .lines()
        .last()
        .unwrap_or("")
        .split_whitespace()
        .filter_map(|x| x.parse().ok())
        .collect();
    if v.len() == 2 {
        (v[1] - v[0]).max(0)
    } else {
        0
    }
}

/// The cleanups that are safer as the owning tool's own command than as
/// an rm. Keyed by the candidate kind the scan reports.
pub fn cleanup_command(kind: &str, root: &str) -> Option<String> {
    let q = crate::sftp::sh_quote(root);
    Some(match kind {
        "journal" => "journalctl --vacuum-size=200M".into(),
        "apt" => "apt-get clean".into(),
        "docker" => "docker system prune -f".into(),
        "snap-cache" => "sh -c 'rm -f /var/lib/snapd/cache/*'".into(),
        "rotated-logs" => {
            "find /var/log -type f \\( -name '*.gz' -o -name '*.xz' -o -name '*.bz2' \
             -o -name '*.zst' -o -name '*.old' -o -regex '.*\\.[0-9]+$' \\) -delete"
                .into()
        }
        "pycache" => format!(
            "find {q} -xdev -type d -name __pycache__ -prune -exec rm -rf {{}} +"
        ),
        _ => return None,
    })
}

/// Run one of the fixed cleanups from `cleanup_command`.
#[tauri::command]
pub async fn disk_cleanup(
    state: State<'_, SshSessions>,
    id: u32,
    kind: String,
    root: String,
    sudo: bool,
) -> Result<i64, String> {
    // __pycache__ folders are regenerated on the next import, wherever
    // they are, so that one needs no path guard
    let body = cleanup_command(&kind, &root).ok_or("unknown cleanup")?;
    let handle = session(&state, id)?;
    let pre = sudo_prefix(sudo);
    let cmd = format!(
        "a=$(df -kP / | awk 'NR==2{{print $4}}'); {pre}{body}; rc=$?; \
         b=$(df -kP / | awk 'NR==2{{print $4}}'); echo \"$a $b\"; exit $rc"
    );
    let cap = exec_capture_capped(&handle, &cmd, Duration::from_secs(15 * 60), 256 * 1024).await?;
    if cap.exit_code != 0 {
        let msg = sudo_hint(&cap.stderr);
        return Err(if msg.is_empty() {
            format!("cleanup failed (exit {})", cap.exit_code)
        } else {
            msg.lines().rev().take(6).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n")
        });
    }
    Ok(freed(&cap.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_summary() {
        let out = "M\t100\t60\t40\t/\nD\t50\t/srv\nD\t70\t/\nF\t30\t/srv/a b.iso\n\
                   E\tiso\t30\t1\nE\t\t5\t2\nS\tnode_modules\t20480\t/srv/x/node_modules\nT\t70\nX\t3\n";
        let s = parse_scan("/", out).unwrap();
        assert_eq!(s.total_kb, 70);
        assert_eq!(s.dirs[0].path, "/");
        assert_eq!(s.files[0].path, "/srv/a b.iso");
        assert_eq!(s.exts.len(), 2);
        assert_eq!(s.exts[1].ext, "");
        assert_eq!(s.candidates[0].kind, "node_modules");
        assert_eq!(s.errors, 3);
        assert_eq!(s.fs.unwrap().mount, "/");
    }

    #[test]
    fn reports_script_error() {
        assert_eq!(
            parse_scan("/x", "E\tnot a directory: /x\n").unwrap_err(),
            "not a directory: /x"
        );
    }

    #[test]
    fn guards_deletes() {
        assert!(delete_refusal("/").is_some());
        assert!(delete_refusal("/home").is_some());
        assert!(delete_refusal("/usr/lib/foo").is_some());
        assert!(delete_refusal("/var/lib/docker").is_some());
        assert!(delete_refusal("/etc").is_some());
        assert!(delete_refusal("relative/x").is_some());
        assert!(delete_refusal("/home/ali/../../etc").is_some());
        assert!(delete_refusal("/home/ali/proj/node_modules").is_none());
        assert!(delete_refusal("/var/log/old.log.1").is_none());
        assert!(delete_refusal("/usrlocal/x").is_none());
    }

    #[test]
    fn progress_survives_split_chunks() {
        let mut p = ProgressParser::new("/");
        assert!(p.feed(b"M\t100\t80\t20\t/\nP\t1"));
        assert_eq!(p.total_kb, 80);
        assert!(p.feed(b"23\nP\t456\n"));
        assert_eq!(p.done_kb, 456);
        // a subfolder of the mount has no known total
        let mut q = ProgressParser::new("/srv/x/");
        q.feed(b"M\t100\t80\t20\t/\n");
        assert_eq!(q.total_kb, 0);
        assert_eq!(without_progress("M\t1\t2\t3\t/\nsudo: nope\nP\t5"), "sudo: nope");
    }

    #[test]
    fn freed_reads_df_delta() {
        assert_eq!(freed("100 350"), 250);
        assert_eq!(freed("100 90"), 0);
        assert_eq!(freed("junk"), 0);
    }
}
