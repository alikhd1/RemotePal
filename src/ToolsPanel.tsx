// Right-sidebar server tools for the terminal's own connection:
// Monitor, Processes, Services, Docker, Network and Traffic. The backend runs a
// fixed read script per tool (`server_tool_query`) and a short list of
// checked actions (`server_tool_action`); everything here is parsing
// and presentation. Polling stops while the tab is hidden.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ChartColumn,
  ChevronDown,
  ChevronRight,
  Container,
  Cpu,
  FileText,
  HardDrive,
  ListOrdered,
  Loader2,
  MemoryStick,
  Monitor,
  Network,
  Play,
  Power,
  PowerOff,
  RefreshCw,
  RotateCw,
  Search,
  Settings2,
  Square,
  X,
} from "lucide-react";

interface ToolOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ToolKey = "monitor" | "processes" | "services" | "docker" | "network" | "traffic";

export const TOOLS: { key: ToolKey; label: string; icon: typeof Activity }[] = [
  { key: "monitor", label: "Monitor", icon: Activity },
  { key: "processes", label: "Processes", icon: ListOrdered },
  { key: "services", label: "Services", icon: Settings2 },
  { key: "docker", label: "Docker", icon: Container },
  { key: "network", label: "Network", icon: Network },
  { key: "traffic", label: "Traffic", icon: ChartColumn },
];

interface Props {
  sessionId: number;
  /** which tool this page shows */
  tool: ToolKey;
  /** the tab is visible and the session alive: poll only then */
  active: boolean;
  onClose: () => void;
}

// ---------- helpers ----------

function fmtBytes(b: number): string {
  if (!isFinite(b) || b < 0) return "–";
  if (b >= 1024 ** 4) return `${(b / 1024 ** 4).toFixed(2)} TB`;
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${Math.round(b)} B`;
}

function fmtRate(b: number): string {
  return `${fmtBytes(b)}/s`;
}

function fmtDuration(secs: number): string {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${Math.floor(secs)}s`;
}

function pctColor(p: number): string {
  if (p >= 90) return "var(--danger)";
  if (p >= 70) return "#e5c07b";
  return "var(--ok)";
}

function Bar({ pct, color }: { pct: number; color?: string }) {
  return (
    <div className="tl-bar">
      <div
        className="tl-bar-fill"
        style={{
          width: `${Math.max(0, Math.min(100, pct))}%`,
          background: color ?? pctColor(pct),
        }}
      />
    </div>
  );
}

/** Ring gauge for one headline percentage. */
function Ring({ pct }: { pct: number }) {
  const r = 26;
  const c = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(100, pct));
  return (
    <svg className="tl-ring" width="64" height="64" viewBox="0 0 64 64">
      <circle cx="32" cy="32" r={r} fill="none" stroke="var(--card)" strokeWidth="6" />
      <circle
        cx="32"
        cy="32"
        r={r}
        fill="none"
        stroke={pctColor(p)}
        strokeWidth="6"
        strokeLinecap="round"
        strokeDasharray={`${(p / 100) * c} ${c}`}
        transform="rotate(-90 32 32)"
      />
      <text x="32" y="36" textAnchor="middle" className="tl-ring-text">
        {Math.round(p)}%
      </text>
    </svg>
  );
}

/** A button that asks "sure?" on the first click and acts on the second. */
function ConfirmButton({
  onConfirm,
  title,
  children,
  danger,
}: {
  onConfirm: () => void;
  title: string;
  children: React.ReactNode;
  danger?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      className={"tl-btn" + (danger ? " danger" : "") + (armed ? " armed" : "")}
      title={armed ? "Click again to confirm" : title}
      onClick={(e) => {
        e.stopPropagation();
        if (armed) {
          setArmed(false);
          onConfirm();
        } else {
          setArmed(true);
        }
      }}
    >
      {armed ? "sure?" : children}
    </button>
  );
}

/** Fetch one tool's raw output, every `everyMs` while `active`. */
function useTool(
  sessionId: number,
  tool: string,
  active: boolean,
  everyMs: number | null,
  /** the traffic tool's interface */
  arg?: string,
) {
  const [out, setOut] = useState<ToolOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [at, setAt] = useState(0);
  // only the newest request's answer counts; timed polls skip while one
  // is still out (nethogs takes a few seconds)
  const seq = useRef(0);
  const inFlight = useRef(0);

  const refresh = useCallback(async () => {
    const n = ++seq.current;
    inFlight.current++;
    setLoading(true);
    try {
      const o = await invoke<ToolOutput>("server_tool_query", { id: sessionId, tool, arg: arg ?? null });
      if (n !== seq.current) return;
      setOut(o);
      setAt(Date.now());
      setError(null);
    } catch (e) {
      if (n === seq.current) setError(String(e));
    } finally {
      inFlight.current--;
      if (n === seq.current) setLoading(false);
    }
  }, [sessionId, tool, arg]);

  useEffect(() => {
    if (!active) return;
    refresh();
    if (everyMs === null) return;
    const t = setInterval(() => {
      if (inFlight.current === 0) refresh();
    }, everyMs);
    return () => clearInterval(t);
  }, [active, everyMs, refresh]);

  return { out, error, loading, refresh, at };
}

/** Run a checked action; returns its output or throws the reason. */
async function runAction(sessionId: number, tool: ToolKey, action: string, target: string) {
  return invoke<ToolOutput>("server_tool_action", { id: sessionId, tool, action, target });
}

function OutputView({ title, text, onClose }: { title: string; text: string; onClose: () => void }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    // logs read from the bottom
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text]);
  return (
    <div className="tl-output">
      <div className="tl-output-head">
        <FileText size={13} />
        <span>{title}</span>
        <button type="button" className="tl-btn" title="Close" onClick={onClose}>
          <X size={13} />
        </button>
      </div>
      <pre ref={ref}>{text || "(no output)"}</pre>
    </div>
  );
}

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <label className="tl-search">
      <Search size={13} />
      <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} spellCheck={false} />
      {value && (
        <button type="button" onClick={() => onChange("")} title="Clear">
          <X size={12} />
        </button>
      )}
    </label>
  );
}

function Head({
  children,
  loading,
  onRefresh,
}: {
  children: React.ReactNode;
  loading: boolean;
  onRefresh: () => void;
}) {
  return (
    <div className="tl-head">
      <span className="tl-dim">{children}</span>
      <button type="button" className="tl-btn" title="Refresh" onClick={onRefresh} disabled={loading}>
        {loading ? <Loader2 size={13} className="du-spin" /> : <RefreshCw size={13} />}
      </button>
    </div>
  );
}

// ---------- Monitor ----------

interface MonitorSnap {
  info: Record<string, string>;
  cpu: Map<string, { total: number; idle: number }>;
  load: number[];
  uptime: number;
  mem: Record<string, number>;
  net: Map<string, { rx: number; tx: number }>;
  disks: { mount: string; size: number; used: number; avail: number; dev: string }[];
  at: number;
}

export function parseMonitor(text: string, at: number): MonitorSnap {
  const s: MonitorSnap = { info: {}, cpu: new Map(), load: [], uptime: 0, mem: {}, net: new Map(), disks: [], at };
  for (const line of text.split("\n")) {
    const sp = line.indexOf(" ");
    if (sp < 0) continue;
    const tag = line.slice(0, sp);
    const rest = line.slice(sp + 1).trim();
    const f = rest.split(/\s+/);
    switch (tag) {
      case "host":
      case "arch":
      case "kernel":
      case "os":
      case "cpumodel":
        s.info[tag] = rest;
        break;
      case "stat":
        s.cpu.set(f[0], { total: +f[1], idle: +f[2] });
        break;
      case "load":
        s.load = f.map(Number);
        break;
      case "up":
        s.uptime = +f[0];
        break;
      case "mem":
        s.mem[f[0]] = +f[1] * 1024;
        break;
      case "net":
        s.net.set(f[0], { rx: +f[1], tx: +f[2] });
        break;
      case "disk":
        s.disks.push({ mount: f[0], size: +f[1] * 1024, used: +f[2] * 1024, avail: +f[3] * 1024, dev: f[4] ?? "" });
        break;
    }
  }
  return s;
}

function cpuPct(now: MonitorSnap, prev: MonitorSnap | null, key: string): number | null {
  const a = now.cpu.get(key);
  const b = prev?.cpu.get(key);
  if (!a || !b) return null;
  const dt = a.total - b.total;
  if (dt <= 0) return null;
  return Math.max(0, Math.min(100, ((dt - (a.idle - b.idle)) / dt) * 100));
}

function MonitorTool({ sessionId, active }: { sessionId: number; active: boolean }) {
  const { out, error, loading, refresh, at } = useTool(sessionId, "monitor", active, 2000);
  const [snaps, setSnaps] = useState<{ now: MonitorSnap; prev: MonitorSnap | null } | null>(null);
  const [showIfaces, setShowIfaces] = useState(false);

  useEffect(() => {
    if (!out) return;
    const now = parseMonitor(out.stdout, at);
    setSnaps((s) => ({ now, prev: s?.now ?? null }));
  }, [out, at]);

  if (!snaps) return <ToolState error={error} />;
  const { now, prev } = snaps;
  const cores = [...now.cpu.keys()].filter((k) => k !== "cpu").sort((a, b) => +a.slice(3) - +b.slice(3));
  const avg = cpuPct(now, prev, "cpu");
  const memTotal = now.mem.MemTotal ?? 0;
  const memUsed = memTotal - (now.mem.MemAvailable ?? 0);
  const swapTotal = now.mem.SwapTotal ?? 0;
  const swapUsed = swapTotal - (now.mem.SwapFree ?? 0);
  const dt = prev ? (now.at - prev.at) / 1000 : 0;
  const ifaces = [...now.net.entries()]
    .map(([name, v]) => {
      const p = prev?.net.get(name);
      return {
        name,
        rx: p && dt > 0 ? Math.max(0, (v.rx - p.rx) / dt) : 0,
        tx: p && dt > 0 ? Math.max(0, (v.tx - p.tx) / dt) : 0,
        total: v.rx + v.tx,
      };
    })
    .sort((a, b) => b.total - a.total);
  const shownIfaces = showIfaces ? ifaces : ifaces.slice(0, 1);

  return (
    <div className="tl-scroll">
      <Head loading={loading} onRefresh={refresh}>
        refreshed every 2 s{error ? ` · ${error}` : ""}
      </Head>

      <section className="tl-card">
        <h4>
          <Monitor size={13} /> System
        </h4>
        <div className="tl-grid">
          <div>
            <label>Host</label>
            <span>{now.info.host || "–"}</span>
          </div>
          <div>
            <label>Architecture</label>
            <span>{now.info.arch || "–"}</span>
          </div>
          <div>
            <label>OS</label>
            <span title={now.info.os}>{now.info.os || "–"}</span>
          </div>
          <div>
            <label>Uptime</label>
            <span>{now.uptime ? fmtDuration(now.uptime) : "–"}</span>
          </div>
          <div className="tl-span2">
            <label>Kernel</label>
            <span>{now.info.kernel || "–"}</span>
          </div>
        </div>
      </section>

      <section className="tl-card">
        <h4>
          <Cpu size={13} /> CPU <span className="tl-dim tl-right">{cores.length} cores</span>
        </h4>
        {now.info.cpumodel && <div className="tl-dim tl-sub">{now.info.cpumodel}</div>}
        <div className="tl-gauge">
          <Ring pct={avg ?? 0} />
          <div className="tl-gauge-body">
            <div className="tl-kv">
              <span>Average</span>
              <strong style={{ color: pctColor(avg ?? 0) }}>{avg === null ? "…" : `${avg.toFixed(1)}%`}</strong>
            </div>
            <div className="tl-cores">
              {cores.map((c) => {
                const p = cpuPct(now, prev, c) ?? 0;
                return (
                  <div key={c} className="tl-core" title={`${c}: ${p.toFixed(1)}%`}>
                    <div style={{ height: `${Math.max(3, p)}%`, background: pctColor(p) }} />
                  </div>
                );
              })}
            </div>
            {now.load.length === 3 && (
              <div className="tl-dim tl-sub">
                load {now.load.map((l) => l.toFixed(2)).join(" · ")}
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="tl-card">
        <h4>
          <MemoryStick size={13} /> Memory
        </h4>
        <div className="tl-gauge">
          <Ring pct={memTotal ? (memUsed / memTotal) * 100 : 0} />
          <div className="tl-gauge-body">
            <div className="tl-kv">
              <span>Physical</span>
              <strong>{memTotal ? `${((memUsed / memTotal) * 100).toFixed(1)}%` : "–"}</strong>
            </div>
            <Bar pct={memTotal ? (memUsed / memTotal) * 100 : 0} />
            <div className="tl-dim tl-mono">
              {fmtBytes(memUsed)} / {fmtBytes(memTotal)}
            </div>
            <div className="tl-kv">
              <span>Swap</span>
              <strong>{swapTotal ? `${((swapUsed / swapTotal) * 100).toFixed(1)}%` : "off"}</strong>
            </div>
            {swapTotal > 0 && (
              <>
                <Bar pct={(swapUsed / swapTotal) * 100} />
                <div className="tl-dim tl-mono">
                  {fmtBytes(swapUsed)} / {fmtBytes(swapTotal)}
                </div>
              </>
            )}
          </div>
        </div>
      </section>

      <section className="tl-card">
        <h4>
          <Network size={13} /> Network
          {ifaces.length > 1 && (
            <button type="button" className="tl-link tl-right" onClick={() => setShowIfaces((v) => !v)}>
              {ifaces.length} interfaces {showIfaces ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
          )}
        </h4>
        {shownIfaces.map((i) => (
          <div key={i.name} className="tl-kv tl-mono">
            <span>{i.name}</span>
            <span>
              ↑ {fmtRate(i.tx)} &nbsp;↓ {fmtRate(i.rx)}
            </span>
          </div>
        ))}
        {ifaces.length === 0 && <div className="tl-dim">no interfaces</div>}
      </section>

      <section className="tl-card">
        <h4>
          <HardDrive size={13} /> Disks
        </h4>
        {now.disks.map((d) => {
          const p = d.size ? (d.used / d.size) * 100 : 0;
          return (
            <div key={d.mount} className="tl-disk" title={d.dev}>
              <div className="tl-kv">
                <span className="tl-mono">{d.mount}</span>
                <strong style={{ color: pctColor(p) }}>{p.toFixed(1)}%</strong>
              </div>
              <Bar pct={p} />
              <div className="tl-dim tl-mono">
                {fmtBytes(d.used)} / {fmtBytes(d.size)} · {fmtBytes(d.avail)} free
              </div>
            </div>
          );
        })}
      </section>
    </div>
  );
}

function ToolState({ error }: { error: string | null }) {
  return (
    <div className="tl-empty">
      {error ? <span className="tl-err">{error}</span> : <Loader2 size={18} className="du-spin" />}
    </div>
  );
}

// ---------- Processes ----------

interface Proc {
  pid: string;
  user: string;
  cpu: number;
  mem: number;
  rss: number;
  age: number;
  name: string;
  args: string;
}

export function parseProcesses(text: string): Proc[] {
  const out: Proc[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!m) continue;
    out.push({
      pid: m[1],
      user: m[2],
      cpu: +m[3],
      mem: +m[4],
      rss: +m[5] * 1024,
      age: +m[6],
      name: m[7],
      args: m[8],
    });
  }
  return out;
}

function ProcessesTool({ sessionId, active }: { sessionId: number; active: boolean }) {
  const { out, error, loading, refresh } = useTool(sessionId, "processes", active, 15000);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<"mem" | "cpu">("mem");
  const [open, setOpen] = useState<string | null>(null);
  const [view, setView] = useState<{ title: string; text: string } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const procs = useMemo(() => (out ? parseProcesses(out.stdout) : []), [out]);
  const shown = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return procs
      .filter((p) => !ql || p.name.toLowerCase().includes(ql) || p.pid.includes(ql) || p.user.toLowerCase().includes(ql) || p.args.toLowerCase().includes(ql))
      .sort((a, b) => (sort === "mem" ? b.mem - a.mem : b.cpu - a.cpu));
  }, [procs, q, sort]);

  async function act(p: Proc, action: string) {
    setMsg(null);
    try {
      const o = await runAction(sessionId, "processes", action, p.pid);
      if (action === "details") setView({ title: `${p.name} (PID ${p.pid})`, text: o.stdout || o.stderr });
      else {
        setMsg(`Sent ${action === "kill" ? "KILL" : "TERM"} to ${p.name} (${p.pid})`);
        setTimeout(refresh, 800);
      }
    } catch (e) {
      setMsg(String(e));
    }
  }

  if (!out) return <ToolState error={error} />;
  if (view) return <OutputView title={view.title} text={view.text} onClose={() => setView(null)} />;
  return (
    <div className="tl-col">
      <div className="tl-top">
        <Head loading={loading} onRefresh={refresh}>
          {procs.length} processes · refreshed every 15 s
        </Head>
        <SearchBox value={q} onChange={setQ} placeholder="Search names, PIDs and users" />
        <div className="tl-seg">
          <button type="button" className={sort === "mem" ? "on" : ""} onClick={() => setSort("mem")}>
            <MemoryStick size={12} /> Memory
          </button>
          <button type="button" className={sort === "cpu" ? "on" : ""} onClick={() => setSort("cpu")}>
            <Cpu size={12} /> CPU
          </button>
          <span className="tl-dim tl-right">{shown.length}</span>
        </div>
        {msg && <div className="tl-msg">{msg}</div>}
      </div>
      <div className="tl-scroll">
        {shown.map((p) => (
          <div key={p.pid} className={"tl-item" + (open === p.pid ? " open" : "")} onClick={() => setOpen(open === p.pid ? null : p.pid)}>
            <div className="tl-row1">
              <span className="tl-name" title={p.args}>
                {p.name}
              </span>
              <span className="tl-dim tl-mono">PID {p.pid}</span>
            </div>
            <div className="tl-dim tl-sub">
              {p.user} · running {fmtDuration(p.age)}
            </div>
            <div className="tl-row1 tl-mono tl-small">
              <span>
                Mem <b className="tl-accent">{fmtBytes(p.rss)}</b> · {p.mem.toFixed(1)}%
              </span>
              <span>
                CPU <b style={{ color: p.cpu > 50 ? "#e5c07b" : undefined }}>{p.cpu.toFixed(1)}%</b>
              </span>
            </div>
            <Bar pct={sort === "mem" ? p.mem : Math.min(100, p.cpu)} color="var(--accent)" />
            {open === p.pid && (
              <div className="tl-expand" onClick={(e) => e.stopPropagation()}>
                <code className="tl-args">{p.args}</code>
                <div className="tl-actions">
                  <button type="button" className="tl-btn" onClick={() => act(p, "details")}>
                    Details
                  </button>
                  <ConfirmButton title="End (SIGTERM)" onConfirm={() => act(p, "term")} danger>
                    End
                  </ConfirmButton>
                  <ConfirmButton title="Force kill (SIGKILL)" onConfirm={() => act(p, "kill")} danger>
                    Kill
                  </ConfirmButton>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- Services ----------

interface Service {
  name: string;
  load: string;
  active: string;
  sub: string;
  desc: string;
  enabled: string;
  custom: boolean;
}

export function parseServices(text: string): { systemd: string; state: string; services: Service[] } {
  const custom = new Set<string>();
  const files = new Map<string, string>();
  const units = new Map<string, Service>();
  let systemd = "";
  let state = "";
  for (const line of text.split("\n")) {
    const f = line.split(" ");
    switch (f[0]) {
      case "systemd":
        systemd = f[1] ?? "";
        break;
      case "state":
        state = f[1] ?? "";
        break;
      case "custom":
        custom.add(f[1]);
        break;
      case "file":
        files.set(f[1], f[2] ?? "");
        break;
      case "unit":
        if (f[1]?.endsWith(".service")) {
          units.set(f[1], { name: f[1], load: f[2], active: f[3], sub: f[4], desc: f.slice(5).join(" "), enabled: "", custom: false });
        }
        break;
    }
  }
  // unit files that aren't loaded still matter (disabled custom services)
  for (const [name, st] of files) {
    if (!units.has(name) && !name.includes("@")) {
      units.set(name, { name, load: "loaded", active: "inactive", sub: "dead", desc: "", enabled: st, custom: false });
    }
  }
  const services = [...units.values()].map((s) => ({
    ...s,
    enabled: s.enabled || files.get(s.name) || "",
    custom: custom.has(s.name),
  }));
  services.sort((a, b) => a.name.localeCompare(b.name));
  return { systemd, state, services };
}

function ServicesTool({ sessionId, active }: { sessionId: number; active: boolean }) {
  const { out, error, loading, refresh } = useTool(sessionId, "services", active, null);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<"all" | "active" | "inactive" | "failed">("all");
  const [view, setView] = useState<{ title: string; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const data = useMemo(() => (out ? parseServices(out.stdout) : null), [out]);

  async function act(s: Service, action: string) {
    setMsg(null);
    setBusy(s.name);
    try {
      const o = await runAction(sessionId, "services", action, s.name);
      if (action === "logs" || action === "status") {
        setView({ title: `${s.name} — ${action}`, text: o.stdout || o.stderr });
      } else {
        setMsg(`${s.name}: ${action} done`);
        await refresh();
      }
    } catch (e) {
      setMsg(String(e));
    } finally {
      setBusy(null);
    }
  }

  if (!data) return <ToolState error={error} />;
  if (view) return <OutputView title={view.title} text={view.text} onClose={() => setView(null)} />;
  if (!data.systemd && data.services.length === 0) {
    return <div className="tl-empty tl-dim">This server doesn't run systemd.</div>;
  }
  const counts = {
    all: data.services.length,
    active: data.services.filter((s) => s.active === "active").length,
    inactive: data.services.filter((s) => s.active === "inactive").length,
    failed: data.services.filter((s) => s.active === "failed").length,
  };
  const ql = q.trim().toLowerCase();
  const shown = data.services.filter(
    (s) =>
      (filter === "all" || s.active === filter) &&
      (!ql || s.name.toLowerCase().includes(ql) || s.desc.toLowerCase().includes(ql)),
  );
  const groups = [
    { title: "Custom services", list: shown.filter((s) => s.custom) },
    { title: "System services", list: shown.filter((s) => !s.custom) },
  ];

  return (
    <div className="tl-col">
      <div className="tl-top">
        <Head loading={loading} onRefresh={refresh}>
          systemd {data.systemd} · {data.state || "unknown"}
        </Head>
        <SearchBox value={q} onChange={setQ} placeholder="Search names and descriptions" />
        <div className="tl-tabs">
          {(["all", "active", "inactive", "failed"] as const).map((k) => (
            <button key={k} type="button" className={filter === k ? "on" : ""} onClick={() => setFilter(k)}>
              {k[0].toUpperCase() + k.slice(1)} <span>{counts[k]}</span>
            </button>
          ))}
        </div>
        {msg && <div className="tl-msg">{msg}</div>}
      </div>
      <div className="tl-scroll">
        {groups.map(
          (g) =>
            g.list.length > 0 && (
              <div key={g.title}>
                <div className="tl-group">
                  {g.title} <span className="tl-dim">{g.list.length}</span>
                </div>
                {g.list.map((s) => {
                  const on = s.active === "active";
                  return (
                    <div key={s.name} className="tl-item">
                      <div className="tl-row1">
                        <span className="tl-name">
                          <span className={"tl-dot " + (s.active === "failed" ? "bad" : on ? "ok" : "")} />
                          {s.name}
                        </span>
                        <span className="tl-actions">
                          {busy === s.name ? (
                            <Loader2 size={13} className="du-spin" />
                          ) : (
                            <>
                              {on ? (
                                <ConfirmButton title="Stop" onConfirm={() => act(s, "stop")} danger>
                                  <Square size={12} />
                                </ConfirmButton>
                              ) : (
                                <button type="button" className="tl-btn" title="Start" onClick={() => act(s, "start")}>
                                  <Play size={12} />
                                </button>
                              )}
                              {on && (
                                <ConfirmButton title="Restart" onConfirm={() => act(s, "restart")}>
                                  <RotateCw size={12} />
                                </ConfirmButton>
                              )}
                              <button type="button" className="tl-btn" title="Logs (journalctl)" onClick={() => act(s, "logs")}>
                                <FileText size={12} />
                              </button>
                            </>
                          )}
                        </span>
                      </div>
                      {s.desc && <div className="tl-dim tl-sub">{s.desc}</div>}
                      <div className="tl-badges">
                        <span className={"tl-badge " + (s.active === "failed" ? "bad" : on ? "ok" : "")}>
                          {s.active === "active" ? (s.sub === "running" ? "Running" : "Active") : s.active[0].toUpperCase() + s.active.slice(1)}
                        </span>
                        {s.enabled && (
                          <button
                            type="button"
                            className={"tl-badge " + (s.enabled === "enabled" ? "ok" : "")}
                            title={
                              s.enabled === "enabled"
                                ? "Starts at boot — click to switch that off"
                                : s.enabled === "disabled"
                                  ? "Doesn't start at boot — click to switch it on"
                                  : `Unit file is ${s.enabled}`
                            }
                            disabled={s.enabled !== "enabled" && s.enabled !== "disabled"}
                            onClick={() => act(s, s.enabled === "enabled" ? "disable" : "enable")}
                          >
                            {s.enabled === "enabled" ? <Power size={10} /> : <PowerOff size={10} />}
                            {s.enabled[0].toUpperCase() + s.enabled.slice(1)}
                          </button>
                        )}
                        <button type="button" className="tl-link" onClick={() => act(s, "status")}>
                          status
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ),
        )}
        {shown.length === 0 && <div className="tl-empty tl-dim">Nothing matches.</div>}
      </div>
    </div>
  );
}

// ---------- Docker ----------

interface DContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
  project: string;
  service: string;
  workdir: string;
}

interface DockerData {
  access: "ok" | "noaccess" | "nodocker";
  version: string;
  compose: string;
  containers: DContainer[];
  images: { repo: string; tag: string; size: string; created: string; id: string }[];
  volumes: { name: string; driver: string }[];
  networks: { name: string; driver: string; scope: string }[];
}

function labelMap(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (s || "").split(",")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

export function parseDocker(text: string): DockerData {
  const d: DockerData = { access: "ok", version: "", compose: "", containers: [], images: [], volumes: [], networks: [] };
  for (const line of text.split("\n")) {
    if (line === "noaccess" || line === "nodocker") {
      d.access = line;
      continue;
    }
    const sp = line.indexOf(" ");
    if (sp < 0) continue;
    const tag = line.slice(0, sp);
    const rest = line.slice(sp + 1).trim();
    if (tag === "version") d.version = rest;
    else if (tag === "compose") d.compose = rest;
    else {
      let j: Record<string, string>;
      try {
        j = JSON.parse(rest);
      } catch {
        continue;
      }
      if (tag === "container") {
        const labels = labelMap(j.Labels);
        d.containers.push({
          id: j.ID,
          name: (j.Names || "").split(",")[0],
          image: j.Image,
          state: j.State,
          status: j.Status,
          ports: j.Ports,
          project: labels["com.docker.compose.project"] ?? "",
          service: labels["com.docker.compose.service"] ?? "",
          workdir: labels["com.docker.compose.project.working_dir"] ?? "",
        });
      } else if (tag === "image") {
        d.images.push({ repo: j.Repository, tag: j.Tag, size: j.Size, created: j.CreatedSince, id: j.ID });
      } else if (tag === "volume") {
        d.volumes.push({ name: j.Name, driver: j.Driver });
      } else if (tag === "network") {
        d.networks.push({ name: j.Name, driver: j.Driver, scope: j.Scope });
      }
    }
  }
  return d;
}

function shortPorts(p: string): string {
  // "0.0.0.0:3000->3000/tcp, [::]:3000->3000/tcp" -> "3000→3000/tcp"
  const seen = new Set<string>();
  for (const part of (p || "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const m = /(?:.*:)?(\d+)->(\d+\/\w+)/.exec(part);
    seen.add(m ? `${m[1]}→${m[2]}` : part);
  }
  return [...seen].join(", ");
}

function DockerTool({ sessionId, active }: { sessionId: number; active: boolean }) {
  const { out, error, loading, refresh } = useTool(sessionId, "docker", active, 20000);
  const [tab, setTab] = useState<"containers" | "images" | "volumes" | "networks">("containers");
  const [view, setView] = useState<{ title: string; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const data = useMemo(() => (out ? parseDocker(out.stdout) : null), [out]);

  async function act(c: DContainer, action: string) {
    setMsg(null);
    setBusy(c.id);
    try {
      const o = await runAction(sessionId, "docker", action, c.id.slice(0, 64));
      if (action === "logs" || action === "inspect") setView({ title: `${c.name} — ${action}`, text: o.stdout || o.stderr });
      else {
        setMsg(`${c.name}: ${action} done`);
        await refresh();
      }
    } catch (e) {
      setMsg(String(e));
    } finally {
      setBusy(null);
    }
  }

  if (!data) return <ToolState error={error} />;
  if (view) return <OutputView title={view.title} text={view.text} onClose={() => setView(null)} />;
  if (data.access === "nodocker") return <div className="tl-empty tl-dim">Docker isn't installed on this server.</div>;
  if (data.access === "noaccess")
    return (
      <div className="tl-empty tl-dim">
        Docker is installed, but this user can't reach it. Add the user to the <code>docker</code> group, or allow passwordless sudo.
      </div>
    );

  const groups = new Map<string, DContainer[]>();
  for (const c of data.containers) {
    const key = c.project || "";
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const ordered = [...groups.entries()].sort((a, b) => (a[0] === "" ? 1 : b[0] === "" ? -1 : a[0].localeCompare(b[0])));

  return (
    <div className="tl-col">
      <div className="tl-top">
        <Head loading={loading} onRefresh={refresh}>
          Docker {data.version || "?"}
          {data.compose && ` · Compose ${data.compose}`}
        </Head>
        <div className="tl-tabs">
          {(
            [
              ["containers", data.containers.length],
              ["images", data.images.length],
              ["volumes", data.volumes.length],
              ["networks", data.networks.length],
            ] as const
          ).map(([k, n]) => (
            <button key={k} type="button" className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
              {k[0].toUpperCase() + k.slice(1)} <span>{n}</span>
            </button>
          ))}
        </div>
        {msg && <div className="tl-msg">{msg}</div>}
      </div>
      <div className="tl-scroll">
        {tab === "containers" &&
          ordered.map(([project, list]) => {
            const running = list.filter((c) => c.state === "running").length;
            const isCollapsed = collapsed.has(project);
            return (
              <div key={project || "(none)"} className="tl-dgroup">
                <button
                  type="button"
                  className="tl-group tl-group-btn"
                  onClick={() =>
                    setCollapsed((s) => {
                      const n = new Set(s);
                      if (n.has(project)) n.delete(project);
                      else n.add(project);
                      return n;
                    })
                  }
                >
                  {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                  <span className={"tl-dot " + (running === list.length ? "ok" : running ? "warn" : "")} />
                  {project || "Standalone containers"}
                  <span className="tl-pill">
                    {running}/{list.length}
                  </span>
                  {list[0]?.workdir && <span className="tl-dim tl-ellip">{list[0].workdir}</span>}
                </button>
                {!isCollapsed &&
                  list.map((c) => {
                    const on = c.state === "running";
                    return (
                      <div key={c.id} className="tl-item">
                        <div className="tl-row1">
                          <span className="tl-name" title={c.image}>
                            <span className={"tl-dot " + (on ? "ok" : c.state === "exited" ? "" : "warn")} />
                            {c.service || c.name}
                          </span>
                          <span className="tl-actions">
                            {busy === c.id ? (
                              <Loader2 size={13} className="du-spin" />
                            ) : (
                              <>
                                {on ? (
                                  <ConfirmButton title="Stop" onConfirm={() => act(c, "stop")} danger>
                                    <Square size={12} />
                                  </ConfirmButton>
                                ) : (
                                  <button type="button" className="tl-btn" title="Start" onClick={() => act(c, "start")}>
                                    <Play size={12} />
                                  </button>
                                )}
                                <ConfirmButton title="Restart" onConfirm={() => act(c, "restart")}>
                                  <RotateCw size={12} />
                                </ConfirmButton>
                                <button type="button" className="tl-btn" title="Logs (last 300 lines)" onClick={() => act(c, "logs")}>
                                  <FileText size={12} />
                                </button>
                              </>
                            )}
                          </span>
                        </div>
                        <div className="tl-dim tl-sub tl-ellip" title={c.ports}>
                          {shortPorts(c.ports) || c.image}
                        </div>
                        <div className="tl-dim tl-sub">
                          {c.status}
                          <button type="button" className="tl-link" onClick={() => act(c, "inspect")}>
                            details
                          </button>
                        </div>
                      </div>
                    );
                  })}
              </div>
            );
          })}
        {tab === "containers" && data.containers.length === 0 && <div className="tl-empty tl-dim">No containers.</div>}
        {tab === "images" &&
          data.images.map((i) => (
            <div key={i.id + i.repo + i.tag} className="tl-item">
              <div className="tl-row1">
                <span className="tl-name">
                  {i.repo}
                  <span className="tl-dim">:{i.tag}</span>
                </span>
                <span className="tl-mono">{i.size}</span>
              </div>
              <div className="tl-dim tl-sub">
                {i.id} · {i.created}
              </div>
            </div>
          ))}
        {tab === "volumes" &&
          data.volumes.map((v) => (
            <div key={v.name} className="tl-item">
              <div className="tl-row1">
                <span className="tl-name tl-ellip" title={v.name}>
                  {v.name}
                </span>
                <span className="tl-dim">{v.driver}</span>
              </div>
            </div>
          ))}
        {tab === "networks" &&
          data.networks.map((n) => (
            <div key={n.name} className="tl-item">
              <div className="tl-row1">
                <span className="tl-name">{n.name}</span>
                <span className="tl-dim">
                  {n.driver} · {n.scope}
                </span>
              </div>
            </div>
          ))}
      </div>
    </div>
  );
}

// ---------- Network ----------

interface Sock {
  proto: string;
  state: string;
  local: string;
  peer: string;
  procs: { name: string; pid: string }[];
}

export function parseSockets(text: string): Sock[] {
  const out: Sock[] = [];
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 6) continue;
    const proc = f.slice(6).join(" ");
    const procs: { name: string; pid: string }[] = [];
    const re = /\("([^"]*)",pid=(\d+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(proc))) procs.push({ name: m[1], pid: m[2] });
    out.push({ proto: f[0], state: f[1], local: f[4], peer: f[5], procs });
  }
  return out;
}

function stateLabel(s: Sock): string {
  if (s.state === "LISTEN" || (s.proto === "udp" && s.state === "UNCONN")) return "Listening";
  if (s.state === "ESTAB") return "Established";
  return s.state.replace(/-/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
}

function NetworkTool({ sessionId, active }: { sessionId: number; active: boolean }) {
  const { out, error, loading, refresh } = useTool(sessionId, "network", active, 10000);
  const [q, setQ] = useState("");
  const [proto, setProto] = useState<"all" | "tcp" | "udp">("all");
  const [state, setState] = useState<"all" | "listen" | "estab" | "other">("all");

  const socks = useMemo(() => (out ? parseSockets(out.stdout) : []), [out]);
  if (!out) return <ToolState error={error} />;
  if (out.stdout.trim() === "" && out.exitCode !== 0)
    return <div className="tl-empty tl-dim">Couldn't list sockets: the server has no <code>ss</code> command.</div>;

  const isListen = (s: Sock) => stateLabel(s) === "Listening";
  const isEstab = (s: Sock) => s.state === "ESTAB";
  const listening = socks.filter(isListen).length;
  const estab = socks.filter(isEstab).length;
  const ql = q.trim().toLowerCase();
  const shown = socks.filter(
    (s) =>
      (proto === "all" || s.proto === proto) &&
      (state === "all" || (state === "listen" ? isListen(s) : state === "estab" ? isEstab(s) : !isListen(s) && !isEstab(s))) &&
      (!ql ||
        s.local.toLowerCase().includes(ql) ||
        s.peer.toLowerCase().includes(ql) ||
        s.state.toLowerCase().includes(ql) ||
        s.procs.some((p) => p.name.toLowerCase().includes(ql) || p.pid.includes(ql))),
  );
  const noProcInfo = socks.length > 0 && socks.every((s) => s.procs.length === 0);

  return (
    <div className="tl-col">
      <div className="tl-top">
        <Head loading={loading} onRefresh={refresh}>
          {socks.length} sockets · {listening} listening · {estab} established
        </Head>
        <SearchBox value={q} onChange={setQ} placeholder="Address, port, state, PID or process" />
        <div className="tl-selects">
          <select value={proto} onChange={(e) => setProto(e.target.value as typeof proto)}>
            <option value="all">All protocols</option>
            <option value="tcp">TCP</option>
            <option value="udp">UDP</option>
          </select>
          <select value={state} onChange={(e) => setState(e.target.value as typeof state)}>
            <option value="all">All states</option>
            <option value="listen">Listening</option>
            <option value="estab">Established</option>
            <option value="other">Other</option>
          </select>
        </div>
        {noProcInfo && <div className="tl-msg tl-dim">Process names need root (passwordless sudo) to show.</div>}
      </div>
      <div className="tl-scroll">
        {shown.slice(0, 500).map((s, i) => {
          const label = stateLabel(s);
          return (
            <div key={i} className="tl-item">
              <div className="tl-row1">
                <span className="tl-badges">
                  <span className="tl-badge">{s.proto.toUpperCase()}</span>
                  <span className={"tl-badge " + (label === "Listening" ? "ok" : label === "Established" ? "info" : "")}>{label}</span>
                </span>
              </div>
              <div className="tl-kv tl-mono tl-small">
                <span className="tl-dim">Local</span>
                <span>{s.local}</span>
              </div>
              <div className="tl-kv tl-mono tl-small">
                <span className="tl-dim">Remote</span>
                <span>{s.peer}</span>
              </div>
              {s.procs.length > 0 && (
                <div className="tl-dim tl-sub tl-ellip" title={s.procs.map((p) => `${p.name} (${p.pid})`).join(", ")}>
                  {s.procs[0].name} (PID {s.procs[0].pid}
                  {s.procs.length > 1 ? ` and ${s.procs.length - 1} more` : ""})
                </div>
              )}
            </div>
          );
        })}
        {shown.length === 0 && <div className="tl-empty tl-dim">Nothing matches.</div>}
      </div>
    </div>
  );
}

// ---------- panel ----------

/** The strip of tool icons down the terminal's right edge. Each icon
 *  opens its tool as its own page; the open one's icon closes it. */
export function ToolRail({
  open,
  onPick,
}: {
  /** the tool whose page is showing, if any */
  open: ToolKey | null;
  onPick: (tool: ToolKey) => void;
}) {
  return (
    <div className="tool-rail">
      {TOOLS.map(({ key, label, icon: Icon }) => (
        <button
          key={key}
          type="button"
          className={open === key ? "on" : ""}
          title={open === key ? `Hide ${label}` : label}
          onClick={() => onPick(key)}
        >
          <Icon size={16} />
        </button>
      ))}
    </div>
  );
}

function ToolsPanel({ sessionId, tool, active, onClose }: Props) {
  const meta = TOOLS.find((t) => t.key === tool) ?? TOOLS[0];
  const Icon = meta.icon;
  return (
    <div className="tools-panel">
      <div className="tl-title">
        <Icon size={15} />
        <h3>{meta.label}</h3>
        <button type="button" className="tl-btn" title="Hide (Ctrl+Alt+B)" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="tl-body">
        {tool === "monitor" && <MonitorTool sessionId={sessionId} active={active} />}
        {tool === "processes" && <ProcessesTool sessionId={sessionId} active={active} />}
        {tool === "services" && <ServicesTool sessionId={sessionId} active={active} />}
        {tool === "docker" && <DockerTool sessionId={sessionId} active={active} />}
        {tool === "network" && <NetworkTool sessionId={sessionId} active={active} />}
        {tool === "traffic" && <TrafficTool sessionId={sessionId} active={active} />}
      </div>
    </div>
  );
}

export default ToolsPanel;

// ---------- traffic: vnstat history + nethogs per program ----------

export interface VnPoint {
  /** what the hover shows, in the server's local time */
  label: string;
  /** short axis label */
  tick: string;
  rx: number;
  tx: number;
}

export interface VnIface {
  name: string;
  rx: number;
  tx: number;
}

export interface TrafficData {
  missing: boolean;
  ifaces: VnIface[];
  ranges: Partial<Record<RangeKey, VnPoint[]>>;
}

type RangeKey = "f" | "h" | "d" | "m";

const RANGES: { key: RangeKey; label: string; json: string; title: string }[] = [
  { key: "f", label: "24 h", json: "fiveminute", title: "Last 24 hours, per 5 minutes" },
  { key: "h", label: "48 h", json: "hour", title: "Last 48 hours, per hour" },
  { key: "d", label: "30 days", json: "day", title: "Last 31 days, per day" },
  { key: "m", label: "12 months", json: "month", title: "Last 12 months, per month" },
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n: number) => String(n).padStart(2, "0");

interface VnEntry {
  date: { year: number; month: number; day?: number };
  time?: { hour: number; minute: number };
  timestamp: number;
  rx: number;
  tx: number;
}

function vnLabel(e: VnEntry, k: RangeKey): { label: string; tick: string } {
  const d = e.date;
  const day = `${d.day ?? 1} ${MONTHS[d.month - 1] ?? "?"}`;
  const hm = e.time ? `${pad2(e.time.hour)}:${pad2(e.time.minute)}` : "";
  if (k === "m") return { label: `${MONTHS[d.month - 1]} ${d.year}`, tick: MONTHS[d.month - 1] ?? "" };
  if (k === "d") return { label: `${day} ${d.year}`, tick: day };
  return { label: `${day}, ${hm}`, tick: k === "h" ? `${pad2(e.time?.hour ?? 0)}:00` : hm };
}

/** Even slots for the 5-minute and hourly views: vnstat leaves out the
 *  intervals it has nothing for, and a chart with holes squeezed out
 *  reads wrong. */
function fillGaps(entries: VnEntry[], step: number, want: number, k: RangeKey): VnPoint[] {
  if (entries.length === 0) return [];
  const byTs = new Map(entries.map((e) => [e.timestamp, e]));
  const last = entries[entries.length - 1].timestamp;
  const out: VnPoint[] = [];
  for (let i = want - 1; i >= 0; i--) {
    const ts = last - i * step;
    const e = byTs.get(ts);
    if (e) {
      out.push({ ...vnLabel(e, k), rx: e.rx, tx: e.tx });
    } else if (ts >= entries[0].timestamp) {
      // a hole inside the data: label it from its neighbour's clock
      const ref = entries[0];
      const off = (ts - ref.timestamp) / 60;
      const mins = (ref.time ? ref.time.hour * 60 + ref.time.minute : 0) + off;
      const hh = Math.floor(((mins % 1440) + 1440) % 1440 / 60);
      const mm = Math.floor(((mins % 60) + 60) % 60);
      const hm = `${pad2(hh)}:${pad2(mm)}`;
      out.push({ label: hm, tick: k === "h" ? `${pad2(hh)}:00` : hm, rx: 0, tx: 0 });
    }
  }
  return out;
}

export function parseTraffic(stdout: string): TrafficData {
  const res: TrafficData = { missing: false, ifaces: [], ranges: {} };
  for (const line of stdout.split("\n")) {
    if (line.trim() === "novnstat") res.missing = true;
    const tag = line.slice(0, 1);
    const body = line.slice(2).trim();
    if (!body.startsWith("{")) continue;
    let j: { interfaces?: { name: string; traffic: Record<string, unknown> & { total?: { rx: number; tx: number } } }[] };
    try {
      j = JSON.parse(body);
    } catch {
      continue;
    }
    const list = j.interfaces ?? [];
    if (tag === "Y") {
      res.ifaces = list.map((i) => ({
        name: i.name,
        rx: i.traffic.total?.rx ?? 0,
        tx: i.traffic.total?.tx ?? 0,
      }));
      continue;
    }
    const r = RANGES.find((x) => x.key.toUpperCase() === tag);
    if (!r || list.length === 0) continue;
    const raw = ((list[0].traffic[r.json] as VnEntry[] | undefined) ?? [])
      .slice()
      .sort((a, b) => a.timestamp - b.timestamp);
    res.ranges[r.key] =
      r.key === "f"
        ? fillGaps(raw, 300, 288, "f")
        : r.key === "h"
          ? fillGaps(raw, 3600, 48, "h")
          : raw.map((e) => ({ ...vnLabel(e, r.key), rx: e.rx, tx: e.tx }));
  }
  return res;
}

export interface HogRow {
  name: string;
  /** the full program as nethogs gives it */
  program: string;
  pid: number;
  uid: number;
  /** bytes per second */
  sent: number;
  recv: number;
}

export interface HogData {
  missing: boolean;
  noAccess: boolean;
  rows: HogRow[];
}

/** nethogs -t lines, "P\t<program>/<pid>/<uid>\t<sent KB/s>\t<recv KB/s>".
 *  The program itself may hold slashes, so pid and uid come off the end. */
export function parseHogs(stdout: string): HogData {
  const res: HogData = { missing: false, noAccess: false, rows: [] };
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (t === "nonethogs") res.missing = true;
    if (t === "noaccess") res.noAccess = true;
    if (!line.startsWith("P\t")) continue;
    const [, who, s, r] = line.split("\t");
    if (!who) continue;
    const parts = who.split("/");
    const uid = Number(parts.pop());
    const pid = Number(parts.pop());
    const program = parts.join("/");
    let name = program;
    if (/^unknown /.test(program)) name = `Unattributed ${program.slice(8)}`;
    else if (program.includes("/") && !program.includes(" ")) name = program.split("/").filter(Boolean).pop() ?? program;
    res.rows.push({
      name,
      program,
      pid: isFinite(pid) ? pid : 0,
      uid: isFinite(uid) ? uid : 0,
      sent: (Number(s) || 0) * 1024,
      recv: (Number(r) || 0) * 1024,
    });
  }
  res.rows.sort((a, b) => b.sent + b.recv - (a.sent + a.recv));
  return res;
}

const RX_COLOR = "var(--accent)";
const TX_COLOR = "#c678dd";

/** Download above the axis, upload below it, one column per interval. */
function TrafficChart({ points, total }: { points: VnPoint[]; total: { rx: number; tx: number } }) {
  const [hover, setHover] = useState<number | null>(null);
  const ref = useRef<SVGSVGElement>(null);
  const n = points.length;
  const maxRx = Math.max(1, ...points.map((p) => p.rx));
  const maxTx = Math.max(1, ...points.map((p) => p.tx));
  // one scale for both halves, so a tall bar means the same either side
  const max = Math.max(maxRx, maxTx);
  const W = 1000;
  const H = 160;
  const mid = H / 2;
  const bw = W / Math.max(n, 1);
  const gap = n > 100 ? 0 : bw * 0.18;
  const h = (v: number) => (v / max) * (mid - 4);
  const ticks = n > 1 ? [0, Math.floor((n - 1) / 2), n - 1] : [0];

  function onMove(e: React.MouseEvent) {
    const r = ref.current?.getBoundingClientRect();
    if (!r || n === 0) return;
    const i = Math.floor(((e.clientX - r.left) / r.width) * n);
    setHover(Math.max(0, Math.min(n - 1, i)));
  }

  const hp = hover !== null ? points[hover] : null;
  return (
    <div className="tr-chart">
      <div className="tr-chart-info">
        {hp ? (
          <>
            <span className="tl-dim">{hp.label}</span>
            <span style={{ color: RX_COLOR }}>
              <ArrowDown size={9} strokeWidth={2.5} /> {fmtBytes(hp.rx)}
            </span>
            <span style={{ color: TX_COLOR }}>
              <ArrowUp size={9} strokeWidth={2.5} /> {fmtBytes(hp.tx)}
            </span>
          </>
        ) : (
          <span className="tl-dim">
            In view ↓ {fmtBytes(total.rx)} · ↑ {fmtBytes(total.tx)} · peak {fmtBytes(max)}
          </span>
        )}
      </div>
      <svg
        ref={ref}
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        {hover !== null && (
          <rect x={hover * bw} y={0} width={bw} height={H} fill="rgba(255,255,255,0.07)" />
        )}
        {points.map((p, i) => (
          <g key={i}>
            {p.rx > 0 && (
              <rect x={i * bw + gap / 2} y={mid - h(p.rx)} width={Math.max(bw - gap, 0.8)} height={h(p.rx)} fill={RX_COLOR} />
            )}
            {p.tx > 0 && (
              <rect x={i * bw + gap / 2} y={mid} width={Math.max(bw - gap, 0.8)} height={h(p.tx)} fill={TX_COLOR} />
            )}
          </g>
        ))}
        <line x1={0} x2={W} y1={mid} y2={mid} stroke="var(--border)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="tr-ticks">
        {ticks.map((i) => (
          <span key={i}>{points[i]?.tick}</span>
        ))}
      </div>
    </div>
  );
}

/** A small running chart of the per-program totals seen this session. */
function Sparkline({ hist }: { hist: { rx: number; tx: number }[] }) {
  const W = 300;
  const H = 40;
  const max = Math.max(1, ...hist.map((p) => Math.max(p.rx, p.tx)));
  const pts = (k: "rx" | "tx") =>
    hist
      .map((p, i) => `${(i / Math.max(hist.length - 1, 1)) * W},${H - (p[k] / max) * (H - 3) - 1}`)
      .join(" ");
  if (hist.length < 2) return null;
  return (
    <svg className="tr-spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
      <polyline points={pts("rx")} fill="none" stroke={RX_COLOR} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      <polyline points={pts("tx")} fill="none" stroke={TX_COLOR} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function LivePrograms({ sessionId, active }: { sessionId: number; active: boolean }) {
  const { out, error, loading, refresh } = useTool(sessionId, "bandwidth", active, 5000);
  const data = useMemo(() => (out ? parseHogs(out.stdout) : null), [out]);
  const [hist, setHist] = useState<{ rx: number; tx: number }[]>([]);
  useEffect(() => {
    if (!data || data.missing || data.noAccess) return;
    const rx = data.rows.reduce((a, r) => a + r.recv, 0);
    const tx = data.rows.reduce((a, r) => a + r.sent, 0);
    setHist((h) => [...h.slice(-59), { rx, tx }]);
  }, [data]);

  const rows = (data?.rows ?? []).filter((r) => r.sent + r.recv > 0);
  const top = Math.max(1, ...rows.map((r) => r.sent + r.recv));
  const totRx = rows.reduce((a, r) => a + r.recv, 0);
  const totTx = rows.reduce((a, r) => a + r.sent, 0);

  return (
    <div className="tl-card">
      <h4>
        <Activity size={13} /> Live, per program
        <span className="tl-right tl-dim tl-small">nethogs · every 5 s</span>
        <button type="button" className="tl-btn" title="Refresh" onClick={refresh} disabled={loading}>
          {loading ? <Loader2 size={12} className="du-spin" /> : <RefreshCw size={12} />}
        </button>
      </h4>
      {error && <div className="tl-err">{error}</div>}
      {data?.missing && (
        <div className="tl-dim tl-small">
          nethogs isn't installed. Install it with <code>sudo apt install nethogs</code>.
        </div>
      )}
      {data?.noAccess && (
        <div className="tl-dim tl-small">
          nethogs needs root. Log in as root, or allow passwordless sudo for this user.
        </div>
      )}
      {data && !data.missing && !data.noAccess && (
        <>
          <div className="tr-totals">
            <span style={{ color: RX_COLOR }}>
              <ArrowDown size={10} strokeWidth={2.5} /> {fmtRate(totRx)}
            </span>
            <span style={{ color: TX_COLOR }}>
              <ArrowUp size={10} strokeWidth={2.5} /> {fmtRate(totTx)}
            </span>
            <span className="tl-dim tl-small tl-right">{rows.length} active</span>
          </div>
          <Sparkline hist={hist} />
          {rows.length === 0 && <div className="tl-dim tl-small tr-quiet">No program is sending or receiving right now.</div>}
          {rows.map((r) => (
            <div key={`${r.program}/${r.pid}`} className="tr-hog" title={`${r.program}\nPID ${r.pid} · UID ${r.uid}`}>
              <div className="tl-row1">
                <span className="tl-name">{r.name}</span>
                <span className="tl-dim tl-small">{r.pid > 0 ? `PID ${r.pid}` : ""}</span>
              </div>
              <div className="tr-hog-bar">
                <div style={{ width: `${(r.recv / top) * 100}%`, background: RX_COLOR }} />
                <div style={{ width: `${(r.sent / top) * 100}%`, background: TX_COLOR }} />
              </div>
              <div className="tr-hog-rates tl-small">
                <span style={{ color: RX_COLOR }}>
                  <ArrowDown size={8} strokeWidth={2.5} /> {fmtRate(r.recv)}
                </span>
                <span style={{ color: TX_COLOR }}>
                  <ArrowUp size={8} strokeWidth={2.5} /> {fmtRate(r.sent)}
                </span>
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function History({ sessionId, active }: { sessionId: number; active: boolean }) {
  const [iface, setIface] = useState<string>(() => localStorage.getItem(`rp.traffic.iface.${sessionId}`) ?? "");
  const [range, setRange] = useState<RangeKey>(() => (localStorage.getItem("rp.traffic.range") as RangeKey) || "f");
  const { out, error, loading, refresh, at } = useTool(sessionId, "traffic", active, 60000, iface || undefined);
  const data = useMemo(() => (out ? parseTraffic(out.stdout) : null), [out]);

  // first visit: the interface that has moved the most, leaving out
  // loopback and the per-container veth pairs
  useEffect(() => {
    if (!data || data.ifaces.length === 0) return;
    if (iface && data.ifaces.some((i) => i.name === iface)) return;
    const pick =
      [...data.ifaces]
        .filter((i) => i.name !== "lo" && !i.name.startsWith("veth"))
        .sort((a, b) => b.rx + b.tx - (a.rx + a.tx))[0] ?? data.ifaces[0];
    setIface(pick.name);
  }, [data, iface]);

  useEffect(() => {
    if (iface) localStorage.setItem(`rp.traffic.iface.${sessionId}`, iface);
  }, [iface, sessionId]);
  useEffect(() => {
    localStorage.setItem("rp.traffic.range", range);
  }, [range]);

  const sel = data?.ifaces.find((i) => i.name === iface);
  const points = data?.ranges[range] ?? [];
  const days = data?.ranges.d ?? [];
  const months = data?.ranges.m ?? [];
  const today = days[days.length - 1];
  const month = months[months.length - 1];
  const sum = (ps: VnPoint[]) => ps.reduce((a, p) => ({ rx: a.rx + p.rx, tx: a.tx + p.tx }), { rx: 0, tx: 0 });
  const inView = sum(points);
  const ifaces = [...(data?.ifaces ?? [])].sort((a, b) => b.rx + b.tx - (a.rx + a.tx));

  return (
    <div className="tl-card">
      <h4>
        <ChartColumn size={13} /> History
        <span className="tl-right tl-dim tl-small">vnstat{at ? ` · ${new Date(at).toLocaleTimeString()}` : ""}</span>
        <button type="button" className="tl-btn" title="Refresh" onClick={refresh} disabled={loading}>
          {loading ? <Loader2 size={12} className="du-spin" /> : <RefreshCw size={12} />}
        </button>
      </h4>
      {error && <div className="tl-err">{error}</div>}
      {data?.missing && (
        <div className="tl-dim tl-small">
          vnstat isn't installed. Install it with <code>sudo apt install vnstat</code>; it starts counting right away and
          the charts fill in over the following hours and days.
        </div>
      )}
      {data && !data.missing && (
        <>
          <div className="tl-selects">
            <select value={iface} onChange={(e) => setIface(e.target.value)} title="Network interface">
              {ifaces.map((i) => (
                <option key={i.name} value={i.name}>
                  {i.name} · {fmtBytes(i.rx + i.tx)}
                </option>
              ))}
            </select>
          </div>
          <div className="tr-sums">
            <div>
              <label>Today</label>
              <span style={{ color: RX_COLOR }}>↓ {today ? fmtBytes(today.rx) : "–"}</span>
              <span style={{ color: TX_COLOR }}>↑ {today ? fmtBytes(today.tx) : "–"}</span>
            </div>
            <div>
              <label>This month</label>
              <span style={{ color: RX_COLOR }}>↓ {month ? fmtBytes(month.rx) : "–"}</span>
              <span style={{ color: TX_COLOR }}>↑ {month ? fmtBytes(month.tx) : "–"}</span>
            </div>
            <div>
              <label>Since counting began</label>
              <span style={{ color: RX_COLOR }}>↓ {sel ? fmtBytes(sel.rx) : "–"}</span>
              <span style={{ color: TX_COLOR }}>↑ {sel ? fmtBytes(sel.tx) : "–"}</span>
            </div>
          </div>
          <div className="tl-seg">
            {RANGES.map((r) => (
              <button key={r.key} type="button" className={range === r.key ? "on" : ""} title={r.title} onClick={() => setRange(r.key)}>
                {r.label}
              </button>
            ))}
          </div>
          {points.length > 0 ? (
            <TrafficChart key={`${iface}-${range}`} points={points} total={inView} />
          ) : (
            <div className="tl-dim tl-small tr-quiet">
              {iface ? "No data for this range yet. vnstat fills it in as time passes." : "Loading…"}
            </div>
          )}
          <div className="tr-legend tl-small">
            <span>
              <i style={{ background: RX_COLOR }} /> Download (received)
            </span>
            <span>
              <i style={{ background: TX_COLOR }} /> Upload (sent)
            </span>
          </div>
        </>
      )}
    </div>
  );
}

function TrafficTool({ sessionId, active }: { sessionId: number; active: boolean }) {
  return (
    <div className="tl-scroll">
      <LivePrograms sessionId={sessionId} active={active} />
      <History sessionId={sessionId} active={active} />
    </div>
  );
}
