//! Right-sidebar server tools: Monitor, Processes, Services, Docker and
//! Network. Each runs on the terminal's own SSH session (no second
//! login) over a short-lived exec channel.
//!
//! Reading is a fixed script per tool whose raw output the frontend
//! parses. Changing things (ending a process, restarting a service or a
//! container) goes through `server_tool_action`, which only knows a fixed
//! list of verbs and checks the target's shape before putting it on a
//! command line. When the login user isn't root, actions (and the reads
//! that need it) use `sudo -n`, so they work with passwordless sudo and
//! fail with a clear message otherwise.

use std::time::Duration;

use serde::Serialize;
use tauri::State;

use crate::ssh::{exec_capture_capped, SshSessions};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolOutput {
    pub exit_code: u32,
    pub stdout: String,
    pub stderr: String,
}

/// `S` before a command: run it directly as root, else via sudo -n when
/// that works without a password, else directly (and live with less).
const SUDO_PRELUDE: &str = r#"if [ "$(id -u)" = 0 ]; then S=""; elif sudo -n true 2>/dev/null; then S="sudo -n"; else S=""; fi
"#;

const MONITOR: &str = r#"echo "host $(hostname 2>/dev/null)"
echo "arch $(uname -m 2>/dev/null)"
echo "kernel $(uname -r 2>/dev/null)"
. /etc/os-release 2>/dev/null && echo "os $PRETTY_NAME"
awk -F: '/^model name/{gsub(/^ +/,"",$2); print "cpumodel " $2; exit}' /proc/cpuinfo 2>/dev/null
awk '/^cpu/{print "stat", $1, $2+$3+$4+$5+$6+$7+$8+$9, $5+$6}' /proc/stat 2>/dev/null
awk '{print "load", $1, $2, $3}' /proc/loadavg 2>/dev/null
awk '{print "up", $1}' /proc/uptime 2>/dev/null
awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree|Buffers|Cached):/{gsub(":","",$1); print "mem", $1, $2}' /proc/meminfo 2>/dev/null
awk 'NR>2{gsub(":","",$1); if ($1!="lo") print "net", $1, $2, $10}' /proc/net/dev 2>/dev/null
df -kPT -x tmpfs -x devtmpfs -x squashfs -x overlay -x efivarfs 2>/dev/null | awk 'NR>1{print "disk", $7, $2, $3, $4, $1}'
"#;

const PROCESSES: &str = r#"ps -eo pid=,user=,pcpu=,pmem=,rss=,etimes=,comm=,args= --sort=-pmem 2>/dev/null | head -n 400
"#;

const SERVICES: &str = r#"echo "systemd $(systemctl --version 2>/dev/null | awk 'NR==1{print $2}')"
echo "state $(systemctl is-system-running 2>/dev/null)"
for f in /etc/systemd/system/*.service; do [ -f "$f" ] && echo "custom ${f##*/}"; done
systemctl list-unit-files --type=service --no-legend --no-pager 2>/dev/null | awk '{print "file", $1, $2}'
systemctl list-units --type=service --all --no-legend --no-pager --plain 2>/dev/null | awk '{d=""; for (i=5;i<=NF;i++) d=d (i>5?" ":"") $i; print "unit", $1, $2, $3, $4, d}'
"#;

const DOCKER: &str = r#"if docker info >/dev/null 2>&1; then D="docker"; elif sudo -n docker info >/dev/null 2>&1; then D="sudo -n docker"; elif command -v docker >/dev/null 2>&1; then echo "noaccess"; exit 0; else echo "nodocker"; exit 0; fi
echo "version $($D version --format '{{.Server.Version}}' 2>/dev/null)"
echo "compose $($D compose version --short 2>/dev/null)"
$D ps -a --no-trunc --format 'container {{json .}}' 2>/dev/null
$D images --format 'image {{json .}}' 2>/dev/null
$D volume ls --format 'volume {{json .}}' 2>/dev/null
$D network ls --format 'network {{json .}}' 2>/dev/null
"#;

const NETWORK: &str = r#"(sudo -n ss -tunapH 2>/dev/null || ss -tunapH 2>/dev/null) | head -n 2000
"#;

/// vnstat history. Always the per-interface yearly totals (small: picks
/// the interface); with an interface named in $1, also its 5-minute
/// (24 h), hourly (48 h), daily (31 d) and monthly (12 m) JSON.
const TRAFFIC: &str = r#"if ! command -v vnstat >/dev/null 2>&1; then echo "novnstat"; exit 0; fi
echo "Y $(vnstat --json y 1 2>/dev/null | tr -d '\n')"
if [ -n "$1" ]; then
  echo "F $(vnstat -i "$1" --json f 288 2>/dev/null | tr -d '\n')"
  echo "H $(vnstat -i "$1" --json h 48 2>/dev/null | tr -d '\n')"
  echo "D $(vnstat -i "$1" --json d 31 2>/dev/null | tr -d '\n')"
  echo "M $(vnstat -i "$1" --json m 12 2>/dev/null | tr -d '\n')"
fi
"#;

/// nethogs: KB/s sent and received per program, from the last of three
/// one-second samples (the first is always empty). Needs root.
const BANDWIDTH: &str = r#"NH=$(command -v nethogs 2>/dev/null || { [ -x /usr/sbin/nethogs ] && echo /usr/sbin/nethogs; })
if [ -z "$NH" ]; then echo "nonethogs"; exit 0; fi
if [ "$(id -u)" != 0 ] && [ -z "$S" ]; then echo "noaccess"; exit 0; fi
$S timeout 12 "$NH" -t -c 3 -d 1 2>/dev/null | awk '/^Refreshing:/{b=""; next} NF{b=b "P\t" $0 "\n"} END{printf "%s", b}'
echo "done"
"#;

/// Interface names as vnstat and the kernel use them.
fn valid_iface(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 32
        && !s.starts_with('-')
        && s.chars().all(|c| c.is_ascii_alphanumeric() || "._@:-".contains(c))
}

fn script_for(tool: &str) -> Option<String> {
    let body = match tool {
        "monitor" => MONITOR,
        "processes" => PROCESSES,
        "services" => SERVICES,
        "docker" => DOCKER,
        "network" => NETWORK,
        "traffic" => TRAFFIC,
        "bandwidth" => return Some(format!("{SUDO_PRELUDE}{BANDWIDTH}")),
        _ => return None,
    };
    Some(body.to_string())
}

async fn run(state: &SshSessions, id: u32, cmd: &str, timeout: u64) -> Result<ToolOutput, String> {
    let handle = state
        .maps
        .handles
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or("no such session")?;
    let cap = exec_capture_capped(&handle, cmd, Duration::from_secs(timeout), 4 * 1024 * 1024).await?;
    Ok(ToolOutput {
        exit_code: cap.exit_code,
        stdout: cap.stdout,
        stderr: cap.stderr,
    })
}

/// Read one tool's data. `tool` is monitor, processes, services, docker
/// or network; the output is line-tagged text the frontend parses.
#[tauri::command]
pub async fn server_tool_query(
    state: State<'_, SshSessions>,
    id: u32,
    tool: String,
    arg: Option<String>,
) -> Result<ToolOutput, String> {
    let script = script_for(&tool).ok_or("unknown tool")?;
    let arg = arg.unwrap_or_default();
    if !arg.is_empty() && (tool != "traffic" || !valid_iface(&arg)) {
        return Err("bad argument".into());
    }
    let q = crate::sftp::sh_quote;
    run(&state, id, &format!("sh -c {} sh {}", q(&script), q(&arg)), 20).await
}

fn valid_pid(s: &str) -> bool {
    !s.is_empty() && s.len() <= 10 && s.bytes().all(|b| b.is_ascii_digit()) && s != "0" && s != "1"
}

fn valid_unit(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 200
        && !s.starts_with('-')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"@._-:\\".contains(&b))
}

fn valid_container(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && !s.starts_with('-')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// The one command line an action runs, or why it's refused. `$S` is
/// sudo (or nothing) from `SUDO_PRELUDE`; `$D` is the docker command.
pub fn action_command(tool: &str, action: &str, target: &str) -> Result<String, String> {
    let bad = || format!("invalid target: {target}");
    Ok(match (tool, action) {
        ("processes", "term" | "kill") => {
            if !valid_pid(target) {
                return Err(bad());
            }
            let sig = if action == "kill" { "KILL" } else { "TERM" };
            format!("kill -{sig} {target} 2>/dev/null || $S kill -{sig} {target}")
        }
        ("processes", "details") => {
            if !valid_pid(target) {
                return Err(bad());
            }
            format!(
                "ps -o pid,ppid,user,pcpu,pmem,rss,vsz,stat,lstart,etime,args -p {target}; \
                 echo; echo \"cwd: $($S readlink /proc/{target}/cwd 2>/dev/null)\"; \
                 echo \"exe: $($S readlink /proc/{target}/exe 2>/dev/null)\"; \
                 echo; echo \"open files: $($S ls /proc/{target}/fd 2>/dev/null | wc -l)\""
            )
        }
        ("services", "start" | "stop" | "restart" | "enable" | "disable") => {
            if !valid_unit(target) {
                return Err(bad());
            }
            format!("$S systemctl {action} -- {}", crate::sftp::sh_quote(target))
        }
        ("services", "logs") => {
            if !valid_unit(target) {
                return Err(bad());
            }
            format!(
                "$S journalctl -u {} -n 300 --no-pager -o short-iso 2>&1",
                crate::sftp::sh_quote(target)
            )
        }
        ("services", "status") => {
            if !valid_unit(target) {
                return Err(bad());
            }
            format!("systemctl status --no-pager -l -- {} 2>&1; true", crate::sftp::sh_quote(target))
        }
        ("docker", "start" | "stop" | "restart") => {
            if !valid_container(target) {
                return Err(bad());
            }
            format!("$D {action} {target}")
        }
        ("docker", "logs") => {
            if !valid_container(target) {
                return Err(bad());
            }
            format!("$D logs --tail 300 --timestamps {target} 2>&1")
        }
        ("docker", "inspect") => {
            if !valid_container(target) {
                return Err(bad());
            }
            format!("$D inspect {target}")
        }
        _ => return Err(format!("unknown action {tool}/{action}")),
    })
}

/// Run one allowed action. Returns its output (logs, details), so the
/// same call serves "show" actions and "do" actions.
#[tauri::command]
pub async fn server_tool_action(
    state: State<'_, SshSessions>,
    id: u32,
    tool: String,
    action: String,
    target: String,
) -> Result<ToolOutput, String> {
    let body = action_command(&tool, &action, &target)?;
    let docker = if tool == "docker" {
        r#"if docker info >/dev/null 2>&1; then D="docker"; else D="sudo -n docker"; fi
"#
    } else {
        ""
    };
    let script = format!("{SUDO_PRELUDE}{docker}{body}\n");
    let out = run(&state, id, &format!("sh -c {}", crate::sftp::sh_quote(&script)), 60).await?;
    let reads = matches!(action.as_str(), "logs" | "details" | "inspect" | "status");
    if out.exit_code != 0 && !reads {
        let msg = out.stderr.trim();
        return Err(if msg.contains("a password is required") || msg.contains("a terminal is required") {
            "This needs root, and sudo asks for a password here. Run it in the terminal instead, or allow passwordless sudo for this user.".into()
        } else if msg.is_empty() {
            format!("{action} failed (exit {})", out.exit_code)
        } else {
            msg.lines().take(6).collect::<Vec<_>>().join("\n")
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_check_their_targets() {
        assert!(action_command("processes", "term", "1234").is_ok());
        assert!(action_command("processes", "term", "1").is_err());
        assert!(action_command("processes", "term", "12; rm -rf /").is_err());
        assert!(action_command("services", "restart", "nginx.service").is_ok());
        assert!(action_command("services", "restart", "getty@tty1.service").is_ok());
        assert!(action_command("services", "restart", "x;reboot").is_err());
        assert!(action_command("services", "restart", "--force").is_err());
        assert!(action_command("docker", "stop", "new-api_db_1").is_ok());
        assert!(action_command("docker", "stop", "a b").is_err());
        assert!(action_command("docker", "rm", "abc").is_err());
        assert!(action_command("shell", "run", "ls").is_err());
    }

    #[test]
    fn every_tool_has_a_script() {
        for t in ["monitor", "processes", "services", "docker", "network", "traffic", "bandwidth"] {
            assert!(script_for(t).is_some());
        }
        assert!(script_for("bogus").is_none());
        assert!(script_for("bandwidth").unwrap().contains("S=\"sudo -n\""));
    }

    #[test]
    fn iface_names_are_checked() {
        for ok in ["eno1", "eth0", "br-66cdaf776ce2", "veth1a2b@if5", "wlp2s0.100"] {
            assert!(valid_iface(ok), "{ok}");
        }
        for bad in ["", "-i", "a b", "eth0;rm", "$(x)", "a/b", &"x".repeat(33)] {
            assert!(!valid_iface(bad), "{bad}");
        }
    }
}
