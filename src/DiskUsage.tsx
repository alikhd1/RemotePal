// Disk usage view: where did this server's disk go?
//
// One scan (`disk_scan`) runs `du` on the server and brings back a
// summary: the folders worth drawing, the biggest files, totals per file
// extension, and cleanup candidates it recognised on the way
// (node_modules, virtualenvs, build output, caches, old logs...). This
// view draws that as a treemap you can drill into, a by-type breakdown,
// a biggest-files list, and suggestions with one-click cleanup. Every
// delete is confirmed first and re-checked by the backend.

import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronRight,
  HardDrive,
  Loader2,
  RefreshCw,
  Search,
  SquareTerminal,
  Trash2,
  X,
  ZoomIn,
} from "lucide-react";
import type { SessionMeta } from "./SnippetsPanel";
import {
  cancelScan,
  clearScanError,
  fmtEta,
  scanProgress,
  setScanResult,
  setViewing,
  startScan,
  useDiskJob,
  useNow,
} from "./diskScanStore";

interface SizedPath {
  path: string;
  kb: number;
}
interface ExtTotal {
  ext: string;
  kb: number;
  count: number;
}
interface Candidate {
  kind: string;
  path: string;
  kb: number;
}
interface FsInfo {
  totalKb: number;
  usedKb: number;
  availKb: number;
  mount: string;
}
export interface DiskScan {
  root: string;
  fs: FsInfo | null;
  totalKb: number;
  dirs: SizedPath[];
  files: SizedPath[];
  exts: ExtTotal[];
  candidates: Candidate[];
  errors: number;
  elapsedMs: number;
  usedSudo: boolean;
}

interface Props {
  sessionId: number;
  meta: SessionMeta;
  onClose: () => void;
}


// ---------- formatting ----------

function fmtKb(kb: number): string {
  if (kb >= 1024 * 1024 * 1024) return `${(kb / 1024 / 1024 / 1024).toFixed(2)} TB`;
  if (kb >= 1024 * 1024) return `${(kb / 1024 / 1024).toFixed(1)} GB`;
  if (kb >= 1024) return `${Math.round(kb / 1024)} MB`;
  return `${Math.round(kb)} KB`;
}

function fmtElapsed(s: number): string {
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

function pct(part: number, whole: number): string {
  if (whole <= 0) return "";
  const p = (part / whole) * 100;
  return p >= 10 ? `${Math.round(p)}%` : `${p.toFixed(1)}%`;
}

function baseName(p: string): string {
  if (p === "/") return "/";
  return p.slice(p.lastIndexOf("/") + 1) || p;
}

function parentOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

function isInside(p: string, dir: string): boolean {
  return dir === "/" ? p !== "/" : p.startsWith(dir + "/");
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// ---------- file types ----------

interface Category {
  key: string;
  label: string;
  color: string;
  exts: string[];
}

const CATEGORIES: Category[] = [
  { key: "video", label: "Video", color: "#e06c75", exts: ["mp4", "mkv", "avi", "mov", "webm", "flv", "wmv", "m4v", "mpg", "mpeg", "m2ts"] },
  { key: "image", label: "Images", color: "#d19a66", exts: ["jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "svg", "heic", "psd", "ico", "avif"] },
  { key: "audio", label: "Audio", color: "#e5c07b", exts: ["mp3", "wav", "flac", "aac", "ogg", "m4a", "opus", "wma"] },
  { key: "archive", label: "Archives & backups", color: "#c678dd", exts: ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst", "lz4", "bak", "backup", "dump"] },
  { key: "diskimg", label: "Disk images & VMs", color: "#b55dc4", exts: ["iso", "img", "qcow2", "vmdk", "vdi", "vhd", "vhdx", "raw"] },
  { key: "db", label: "Databases", color: "#56b6c2", exts: ["db", "sqlite", "sqlite3", "sql", "ibd", "mdb", "ldb", "wal", "frm", "myd", "myi", "rdb", "aof"] },
  { key: "log", label: "Logs", color: "#98c379", exts: ["log", "journal", "out", "err"] },
  { key: "git", label: "Git data", color: "#7f9f5f", exts: ["pack", "idx", "rev"] },
  { key: "build", label: "Compiled & libraries", color: "#61afef", exts: ["so", "a", "o", "pyc", "class", "jar", "whl", "deb", "rpm", "dll", "exe", "bin", "wasm", "node", "rlib", "rmeta", "lib", "dylib", "d", "map"] },
  { key: "code", label: "Code & text", color: "#4f8fc9", exts: ["py", "js", "mjs", "cjs", "ts", "tsx", "jsx", "go", "rs", "c", "h", "cc", "cpp", "hpp", "java", "kt", "rb", "php", "html", "css", "scss", "json", "yml", "yaml", "xml", "md", "txt", "csv", "toml", "ini", "conf", "sh", "lock", "vue"] },
  { key: "doc", label: "Documents", color: "#a0a8b8", exts: ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "epub"] },
  { key: "noext", label: "No extension", color: "#7d8590", exts: [""] },
  { key: "other", label: "Other", color: "#5c6370", exts: [] },
];

const EXT_TO_CAT = new Map<string, Category>();
for (const c of CATEGORIES) for (const e of c.exts) EXT_TO_CAT.set(e, c);
const OTHER_CAT = CATEGORIES[CATEGORIES.length - 1];

function categoryOfExt(ext: string): Category {
  return EXT_TO_CAT.get(ext) ?? OTHER_CAT;
}

function extOfPath(p: string): string {
  const n = baseName(p).toLowerCase();
  if (/\.log(\.\d+)?(\.(gz|xz|bz2|zst))?$/.test(n)) return "log";
  if (/\.so(\.\d+)+$/.test(n)) return "so";
  const m = /\.([a-z0-9_+-]{1,10})$/.exec(n);
  if (!m || n.startsWith(".") && n.indexOf(".", 1) < 0) return "";
  return /^\d+$/.test(m[1]) ? "#" : m[1];
}

// ---------- the tree ----------

interface TNode {
  path: string;
  name: string;
  kb: number;
  kind: "dir" | "file" | "rest";
  children: TNode[];
}

/** Turn the flat dir/file lists into a tree. Each folder gets a "rest"
 *  leaf for whatever its listed children don't account for (small files
 *  and folders below the scan's size floor). */
function buildTree(scan: DiskScan): TNode {
  const nodes = new Map<string, TNode>();
  const root: TNode = {
    path: scan.root,
    name: scan.root,
    kb: scan.totalKb,
    kind: "dir",
    children: [],
  };
  nodes.set(scan.root, root);
  const dirs = [...scan.dirs]
    .filter((d) => d.path !== scan.root && isInside(d.path, scan.root))
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  const nearest = (p: string): TNode => {
    let cur = parentOf(p);
    while (!nodes.has(cur) && cur !== "/" && cur.length > 0) cur = parentOf(cur);
    return nodes.get(cur) ?? root;
  };
  for (const d of dirs) {
    const n: TNode = { path: d.path, name: baseName(d.path), kb: d.kb, kind: "dir", children: [] };
    nearest(d.path).children.push(n);
    nodes.set(d.path, n);
  }
  for (const f of scan.files) {
    if (!isInside(f.path, scan.root)) continue;
    const parent = nearest(f.path);
    // a file whose folder fell below the floor still shows, named relative
    // to the nearest folder that is drawn
    const rel = f.path.slice(parent.path === "/" ? 1 : parent.path.length + 1);
    parent.children.push({ path: f.path, name: rel, kb: f.kb, kind: "file", children: [] });
  }
  const finish = (n: TNode) => {
    n.children.sort((a, b) => b.kb - a.kb);
    n.children.forEach(finish);
    const listed = n.children.reduce((s, c) => s + c.kb, 0);
    const rest = n.kb - listed;
    if (n.kind === "dir" && rest > n.kb * 0.002 && rest > 0) {
      n.children.push({
        path: n.path,
        name: n.children.length ? "smaller items" : "files",
        kb: rest,
        kind: "rest",
        children: [],
      });
    }
  };
  finish(root);
  return root;
}

function findNode(root: TNode, path: string): TNode | null {
  if (root.path === path && root.kind === "dir") return root;
  for (const c of root.children) {
    if (c.kind === "dir" && (c.path === path || isInside(path, c.path))) {
      const hit = findNode(c, path);
      if (hit) return hit;
    }
  }
  return null;
}

/** Drop deleted paths from a scan and take their size off every folder
 *  above them, so the view updates without a rescan. */
function removeFromScan(scan: DiskScan, gone: { path: string; kb: number }[]): DiskScan {
  const dropped = (p: string) => gone.some((g) => p === g.path || isInside(p, g.path));
  const lessFor = (p: string) =>
    gone.reduce((s, g) => (isInside(g.path, p) ? s + g.kb : s), 0);
  return {
    ...scan,
    totalKb: Math.max(0, scan.totalKb - lessFor(scan.root)),
    dirs: scan.dirs
      .filter((d) => !dropped(d.path))
      .map((d) => ({ ...d, kb: Math.max(0, d.kb - lessFor(d.path)) })),
    files: scan.files.filter((f) => !dropped(f.path)),
    candidates: scan.candidates.filter((c) => !dropped(c.path)),
  };
}

// ---------- treemap layout (squarified) ----------

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function squarify<T extends { kb: number }>(items: T[], r: Rect): (Rect & { item: T })[] {
  const live = items.filter((i) => i.kb > 0);
  const total = live.reduce((s, i) => s + i.kb, 0);
  if (total <= 0 || r.w <= 0 || r.h <= 0) return [];
  const scale = (r.w * r.h) / total;
  let rest = live.map((item) => ({ item, a: item.kb * scale }));
  let { x, y, w, h } = r;
  const out: (Rect & { item: T })[] = [];
  const worst = (row: { a: number }[], side: number) => {
    const s = row.reduce((t, e) => t + e.a, 0);
    const max = Math.max(...row.map((e) => e.a));
    const min = Math.min(...row.map((e) => e.a));
    return Math.max((side * side * max) / (s * s), (s * s) / (side * side * min));
  };
  while (rest.length > 0) {
    const side = Math.min(w, h);
    let n = 1;
    while (n < rest.length && worst(rest.slice(0, n + 1), side) <= worst(rest.slice(0, n), side)) n++;
    const row = rest.slice(0, n);
    const s = row.reduce((t, e) => t + e.a, 0);
    if (w >= h) {
      const cw = s / h;
      let cy = y;
      for (const e of row) {
        const eh = e.a / cw;
        out.push({ x, y: cy, w: cw, h: eh, item: e.item });
        cy += eh;
      }
      x += cw;
      w -= cw;
    } else {
      const rh = s / w;
      let cx = x;
      for (const e of row) {
        const ew = e.a / rh;
        out.push({ x: cx, y, w: ew, h: rh, item: e.item });
        cx += ew;
      }
      y += rh;
      h -= rh;
    }
    rest = rest.slice(n);
  }
  return out;
}

const FOLDER_COLORS = [
  "#4f8fc9", "#c678dd", "#56b6c2", "#d19a66", "#98c379",
  "#e06c75", "#e5c07b", "#7f9fd5", "#b5835a", "#5fb3a1",
];

function blockColor(n: TNode, folderColor: string): string {
  if (n.kind === "file") return categoryOfExt(extOfPath(n.path)).color;
  if (n.kind === "rest") return "#3a3f47";
  return folderColor;
}

// ---------- suggestions ----------

type Action = "delete" | "command" | "inspect";

interface KindInfo {
  title: string;
  why: string;
  action: Action;
  /** safe: rebuilt or re-downloaded on demand. review: look first */
  level: "safe" | "review";
  /** shown for command cleanups so the user knows what runs */
  command?: string;
}

const KINDS: Record<string, KindInfo> = {
  node_modules: { title: "Node.js dependencies", why: "npm / pnpm install brings them back. Skip projects that are running from this folder right now.", action: "delete", level: "safe" },
  "rust-target": { title: "Rust build output", why: "cargo build recreates it.", action: "delete", level: "safe" },
  "build-cache": { title: "Build cache", why: "Next.js, Gradle, pytest and similar tools rebuild it on the next run.", action: "delete", level: "safe" },
  venv: { title: "Python virtualenv", why: "Recreated with python -m venv and pip install. An app running from it stops working until then.", action: "delete", level: "review" },
  "user-cache": { title: "User cache (~/.cache)", why: "Go build cache, pip, npm and others; programs refill what they need.", action: "delete", level: "safe" },
  "pkg-cache": { title: "Package download cache", why: "Downloaded again when a build needs it.", action: "delete", level: "safe" },
  trash: { title: "Desktop trash", why: "Files already sent to the trash.", action: "delete", level: "safe" },
  crash: { title: "Crash reports", why: "Old crash dumps in /var/crash.", action: "delete", level: "safe" },
  core: { title: "Core dump", why: "Memory dump left by a crashed program.", action: "delete", level: "safe" },
  apt: { title: "APT package cache", why: "Downloaded .deb files of packages that are already installed.", action: "command", level: "safe", command: "apt-get clean" },
  journal: { title: "systemd journal", why: "Old system logs. This keeps the newest 200 MB.", action: "command", level: "safe", command: "journalctl --vacuum-size=200M" },
  "rotated-logs": { title: "Rotated logs in /var/log", why: "Old, already-rotated log files (.1, .gz...). Current logs are kept.", action: "command", level: "safe", command: "find /var/log -type f (rotated: .1 .gz .xz .old ...) -delete" },
  pycache: { title: "Python bytecode (__pycache__)", why: "Python writes these again on the next import.", action: "command", level: "safe", command: "find <folder> -name __pycache__ -exec rm -rf" },
  docker: { title: "Docker data", why: "Removes stopped containers, unused networks, dangling images and build cache. Volumes and running containers are kept.", action: "command", level: "review", command: "docker system prune -f" },
  "snap-cache": { title: "Snap cache", why: "Downloaded snap packages kept after install.", action: "command", level: "safe", command: "rm -f /var/lib/snapd/cache/*" },
  tmp: { title: "Temporary files", why: "Programs may still be using what's here; open it and pick old files instead of wiping it.", action: "inspect", level: "review" },
  "big-file": { title: "Large archive or image", why: "A backup, dump or disk image. Check you still need it.", action: "delete", level: "review" },
};

const AGGREGATE_KINDS = new Set(["pycache", "rotated-logs"]);
const BIG_FILE_EXTS = new Set(["iso", "img", "qcow2", "vmdk", "vdi", "vhd", "vhdx", "tar", "gz", "tgz", "zip", "7z", "rar", "xz", "bz2", "zst", "bak", "backup", "dump", "sql"]);

interface Suggestion extends Candidate {
  info: KindInfo;
  id: string;
}

function buildSuggestions(scan: DiskScan): Suggestion[] {
  const all: Candidate[] = [...scan.candidates];
  for (const f of scan.files) {
    if (f.kb >= 200 * 1024 && BIG_FILE_EXTS.has(extOfPath(f.path))) {
      all.push({ kind: "big-file", path: f.path, kb: f.kb });
    }
  }
  // keep the outermost of nested candidates (node_modules inside ~/.cache)
  const pathKinds = all.filter((c) => !AGGREGATE_KINDS.has(c.kind));
  const kept = all.filter(
    (c) =>
      AGGREGATE_KINDS.has(c.kind) ||
      !pathKinds.some((o) => o !== c && isInside(c.path, o.path)),
  );
  return kept
    .filter((c) => KINDS[c.kind])
    .map((c) => ({ ...c, info: KINDS[c.kind], id: `${c.kind}:${c.path}` }))
    .sort((a, b) => b.kb - a.kb);
}

// ---------- scan indicator ----------

/** Small marker for the toolbar and the terminal's info bar: a spinner
 *  and percent while this session's scan runs, a dot when a finished one
 *  hasn't been looked at. Renders nothing otherwise. */
export function DiskScanBadge({ sessionId }: { sessionId: number | undefined }) {
  const job = useDiskJob(sessionId);
  const now = useNow(!!job?.scanning, 1000);
  if (!job) return null;
  if (job.scanning) {
    const { fraction, etaSec } = scanProgress(job, now);
    return (
      <span
        className="du-badge-run"
        title={`Scanning ${job.path}${etaSec !== null ? ` — ${fmtEta(etaSec)}` : ""}`}
      >
        <Loader2 size={11} className="du-spin" />
        {fraction !== null && `${Math.round(fraction * 100)}%`}
      </span>
    );
  }
  if (job.unseen) {
    return (
      <span
        className={"du-badge-dot" + (job.error ? " err" : "")}
        title={job.error ? "Disk scan failed — open to see why" : "Disk scan finished — open to see it"}
      />
    );
  }
  return null;
}

// ---------- component ----------

type SideTab = "suggest" | "types" | "files";

interface Pending {
  title: string;
  lines: string[];
  kb: number;
  verb: string;
  run: () => Promise<number>;
  onDone: (freed: number) => void;
}

function DiskUsage({ sessionId, meta, onClose }: Props) {
  // the scan itself lives in diskScanStore, so it keeps running (and its
  // result keeps) while this dialog is closed
  const job = useDiskJob(sessionId);
  const scan = job?.result ?? null;
  const scanning = job?.scanning ?? false;
  const now = useNow(scanning, 500);
  const elapsed = job ? Math.max(0, Math.floor((now - job.startedAt) / 1000)) : 0;
  const progress = job ? scanProgress(job, now) : { fraction: null, etaSec: null };
  const [path, setPath] = useState(() => job?.path ?? "/");
  const [sudo, setSudo] = useState(() => scan?.usedSudo ?? meta.user !== "root");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<string>(() => scan?.root ?? "/");
  const [selected, setSelected] = useState<TNode | null>(null);
  const [hover, setHover] = useState<TNode | null>(null);
  const [side, setSide] = useState<SideTab>("suggest");
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Set<string>>(new Set());
  const mapRef = useRef<HTMLDivElement>(null);
  const [mapSize, setMapSize] = useState({ w: 0, h: 0 });

  useEffect(() => {
    setViewing(sessionId, true);
    return () => setViewing(sessionId, false);
  }, [sessionId]);

  // a new scan (not a delete trimming the old one) starts the view over
  const seq = job?.seq ?? 0;
  const firstSeq = useRef(seq);
  useEffect(() => {
    if (seq === firstSeq.current) return;
    firstSeq.current = seq;
    if (job?.result) {
      setPath(job.result.root);
      setView(job.result.root);
    }
    setSelected(null);
    setDone(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seq]);

  useEffect(() => {
    if (job?.error) {
      setError(job.error);
      clearScanError(sessionId);
    }
  }, [job?.error, sessionId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !pending) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, pending]);

  useEffect(() => {
    const el = mapRef.current;
    if (!el) return;
    const measure = () => setMapSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [scan]);

  function runScan(target: string) {
    setError(null);
    setNotice(null);
    startScan(sessionId, target, sudo);
  }

  function openInTerminal() {
    const q = shQuote(path.trim() || "/");
    const cmd =
      `if command -v gdu >/dev/null; then gdu ${q}; ` +
      `elif command -v ncdu >/dev/null; then ncdu -x ${q}; ` +
      `else sudo apt-get install -y ncdu && ncdu -x ${q}; fi\r`;
    invoke("ssh_write", { id: sessionId, data: cmd }).catch(() => {});
    onClose();
  }

  const tree = useMemo(() => (scan ? buildTree(scan) : null), [scan]);
  const current = useMemo(
    () => (tree ? findNode(tree, view) ?? tree : null),
    [tree, view],
  );
  const suggestions = useMemo(() => (scan ? buildSuggestions(scan) : []), [scan]);
  const openSuggestions = suggestions.filter((s) => !done.has(s.id));
  const reclaimSafe = openSuggestions
    .filter((s) => s.info.level === "safe" && s.info.action !== "inspect")
    .reduce((t, s) => t + s.kb, 0);

  const categories = useMemo(() => {
    if (!scan) return [];
    const by = new Map<string, { cat: Category; kb: number; count: number; exts: ExtTotal[] }>();
    for (const e of scan.exts) {
      const cat = categoryOfExt(e.ext);
      const row = by.get(cat.key) ?? { cat, kb: 0, count: 0, exts: [] };
      row.kb += e.kb;
      row.count += e.count;
      row.exts.push(e);
      by.set(cat.key, row);
    }
    return [...by.values()].sort((a, b) => b.kb - a.kb);
  }, [scan]);
  const typesTotal = categories.reduce((t, c) => t + c.kb, 0);

  // ----- deleting -----

  function askDelete(items: { path: string; kb: number }[], ids: string[] = []) {
    if (!scan) return;
    const kb = items.reduce((t, i) => t + i.kb, 0);
    setPending({
      title: items.length === 1 ? `Delete ${baseName(items[0].path)}?` : `Delete ${items.length} items?`,
      lines: items.map((i) => `${i.path}  (${fmtKb(i.kb)})`),
      kb,
      verb: "Delete",
      run: () =>
        invoke<number>("disk_delete", {
          id: sessionId,
          paths: items.map((i) => i.path),
          sudo: scan.usedSudo,
        }),
      onDone: () => {
        setScanResult(sessionId, removeFromScan(scan, items));
        setDone((d) => new Set([...d, ...ids]));
        if (selected && items.some((i) => i.path === selected.path || isInside(selected.path, i.path)))
          setSelected(null);
      },
    });
  }

  function askCommand(s: Suggestion) {
    if (!scan) return;
    setPending({
      title: s.info.title,
      lines: [`Runs on the server${scan.usedSudo ? " as root" : ""}:`, s.info.command ?? s.kind],
      kb: s.kb,
      verb: "Run cleanup",
      run: () =>
        invoke<number>("disk_cleanup", {
          id: sessionId,
          kind: s.kind,
          root: scan.root,
          sudo: scan.usedSudo,
        }),
      onDone: () => setDone((d) => new Set([...d, s.id])),
    });
  }

  function actOn(s: Suggestion) {
    if (s.info.action === "delete") askDelete([{ path: s.path, kb: s.kb }], [s.id]);
    else if (s.info.action === "command") askCommand(s);
    else {
      setView(s.path);
      setSelected(null);
    }
  }

  async function confirmPending() {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      const freed = await pending.run();
      pending.onDone(freed);
      setNotice(
        freed > 0
          ? `Freed ${fmtKb(freed)} on the disk.`
          : "Done. The filesystem reports no change yet (space held by open files frees when they close).",
      );
      setPending(null);
    } catch (e) {
      setError(String(e));
      setPending(null);
    } finally {
      setBusy(false);
    }
  }

  // ----- treemap -----

  const blocks = useMemo(() => {
    if (!current || mapSize.w < 10 || mapSize.h < 10) return [];
    const out: { n: TNode; r: Rect; depth: number; color: string; box: boolean }[] = [];
    const place = (n: TNode, r: Rect, depth: number, color: string | null) => {
      const rects = squarify(n.children, r);
      rects.forEach((rc, i) => {
        if (rc.w * rc.h < 4) return;
        const c = rc.item;
        const col = color ?? FOLDER_COLORS[i % FOLDER_COLORS.length];
        const nestable =
          c.kind === "dir" && depth < 2 && rc.w > 70 && rc.h > 46 && c.children.length > 0;
        out.push({ n: c, r: rc, depth, color: col, box: nestable });
        if (nestable) {
          place(c, { x: rc.x + 2, y: rc.y + 17, w: rc.w - 4, h: rc.h - 19 }, depth + 1, col);
        }
      });
    };
    place(current, { x: 0, y: 0, w: mapSize.w, h: mapSize.h }, 0, null);
    return out;
  }, [current, mapSize]);

  const crumbs = useMemo(() => {
    if (!scan || !current) return [];
    const list: string[] = [current.path];
    let p = current.path;
    while (p !== scan.root && p !== "/") {
      p = parentOf(p);
      list.unshift(p);
      if (p === scan.root) break;
    }
    return list;
  }, [scan, current]);

  const info = hover ?? selected;
  const fs = scan?.fs ?? null;

  return (
    <div className="modal-overlay du-overlay" onMouseDown={onClose}>
      <div className="du-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <div className="du-head">
          <HardDrive size={17} className="du-head-icon" />
          <h3>Disk usage</h3>
          <span className="du-dim">
            {meta.user}@{meta.host}
          </span>
          <form
            className="du-scanbar"
            onSubmit={(e) => {
              e.preventDefault();
              if (!scanning) runScan(path);
            }}
          >
            <input
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder="/"
              spellCheck={false}
              title="Folder to scan (stays on its filesystem)"
            />
            <label
              className="du-check"
              title="Scan with sudo -n so folders other users own are counted too. Needs passwordless sudo."
            >
              <input type="checkbox" checked={sudo} onChange={(e) => setSudo(e.target.checked)} />
              as root
            </label>
            {scanning ? (
              <button type="button" onClick={() => cancelScan(sessionId)}>
                <X size={14} /> Cancel
              </button>
            ) : (
              <button type="submit" className="accent-btn">
                {scan ? <RefreshCw size={14} /> : <Search size={14} />}
                {scan ? "Rescan" : "Scan"}
              </button>
            )}
          </form>
          <button
            type="button"
            className="du-icon-btn"
            title="Browse this folder interactively in the terminal with gdu or ncdu (installs ncdu with apt if neither is there)"
            onClick={openInTerminal}
          >
            <SquareTerminal size={15} />
          </button>
          <button type="button" className="du-icon-btn" title="Close (Esc)" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {error && <div className="files-error du-msg">{error}</div>}
        {notice && (
          <div className="du-notice du-msg">
            <Check size={14} /> {notice}
            <button type="button" onClick={() => setNotice(null)}>
              <X size={12} />
            </button>
          </div>
        )}

        {scanning && job && (
          <div className="du-empty">
            <Loader2 size={28} className="du-spin" />
            <div>
              Scanning <strong>{job.path}</strong>…
            </div>
            {progress.fraction !== null && (
              <div className="du-progress">
                <div className="du-bar du-bar-wide">
                  <div className="du-bar-fill" style={{ width: `${progress.fraction * 100}%` }} />
                </div>
                <span>{Math.round(progress.fraction * 100)}%</span>
              </div>
            )}
            <div className="du-dim">
              {fmtKb(job.doneKb)} counted · {fmtElapsed(elapsed)}
              {progress.etaSec !== null
                ? ` · ${fmtEta(progress.etaSec)}`
                : progress.fraction === null
                  ? " · no estimate for a folder scanned the first time"
                  : " · estimating…"}
            </div>
            <div className="du-dim">
              It runs in the background: close this and keep working. The Disk button shows when it's done.
            </div>
            <button type="button" className="accent-btn" onClick={onClose}>
              Keep working
            </button>
          </div>
        )}

        {!scanning && !scan && (
          <div className="du-empty">
            <HardDrive size={34} className="du-dim" />
            <div>See which folders and file types fill this server's disk, and what's safe to clear.</div>
            <div className="du-dim">
              Uses the server's own <code>du</code>; nothing gets installed. Scan <code>/</code> as root for the
              whole picture.
            </div>
            <button type="button" className="accent-btn" onClick={() => runScan(path)}>
              <Search size={14} /> Scan {path || "/"}
            </button>
          </div>
        )}

        {!scanning && scan && current && (
          <>
            <div className="du-summary">
              {fs && fs.totalKb > 0 && (
                <div className="du-fs" title={`${fs.mount}: ${fmtKb(fs.usedKb)} used of ${fmtKb(fs.totalKb)}`}>
                  <span>
                    Disk <code>{fs.mount}</code>
                  </span>
                  <div className="du-bar">
                    <div
                      className={"du-bar-fill" + (fs.usedKb / fs.totalKb > 0.9 ? " hot" : "")}
                      style={{ width: `${Math.min(100, (fs.usedKb / fs.totalKb) * 100)}%` }}
                    />
                  </div>
                  <span>
                    {fmtKb(fs.usedKb)} / {fmtKb(fs.totalKb)} · <strong>{fmtKb(fs.availKb)} free</strong>
                  </span>
                </div>
              )}
              <span className="du-dim">
                {scan.root} holds {fmtKb(scan.totalKb)}
                {fs && fs.usedKb > 0 && ` (${pct(scan.totalKb, fs.usedKb)} of used)`} · scanned in{" "}
                {Math.max(1, Math.round(scan.elapsedMs / 1000))}s
              </span>
              {scan.errors > 0 && (
                <span
                  className="du-warn"
                  title="du couldn't read these (usually permission denied), so their size is missing from the totals."
                >
                  <AlertTriangle size={13} /> {scan.errors} unreadable
                  {!scan.usedSudo && " — scan as root to include them"}
                </span>
              )}
            </div>

            <div className="du-body">
              <div className="du-main">
                <div className="du-crumbs">
                  <button
                    type="button"
                    className="du-icon-btn"
                    title="Up one level"
                    disabled={current.path === scan.root}
                    onClick={() => {
                      setView(parentOf(current.path));
                      setSelected(null);
                    }}
                  >
                    <ArrowUp size={14} />
                  </button>
                  {crumbs.map((c, i) => (
                    <span key={c} className="du-crumb">
                      {i > 0 && <ChevronRight size={12} className="du-dim" />}
                      <button
                        type="button"
                        onClick={() => {
                          setView(c);
                          setSelected(null);
                        }}
                      >
                        {i === 0 ? c : baseName(c)}
                      </button>
                    </span>
                  ))}
                  <span className="du-dim du-crumb-size">{fmtKb(current.kb)}</span>
                </div>
                <div className="du-map" ref={mapRef} onMouseLeave={() => setHover(null)}>
                  {blocks.map(({ n, r, depth, color, box }) => (
                    <div
                      key={`${n.kind}:${n.path}:${n.name}`}
                      className={
                        "du-block" +
                        (box ? " box" : "") +
                        (n.kind === "rest" ? " rest" : "") +
                        (selected && selected.path === n.path && selected.kind === n.kind ? " sel" : "")
                      }
                      style={{
                        left: r.x,
                        top: r.y,
                        width: Math.max(0, r.w - 1),
                        height: Math.max(0, r.h - 1),
                        background: box ? `${color}22` : blockColor(n, depth === 0 ? color : `${color}`),
                        borderColor: box ? `${color}99` : undefined,
                        opacity: !box && n.kind === "dir" && depth > 0 ? 0.78 : undefined,
                      }}
                      onMouseEnter={() => setHover(n)}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelected(n);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        if (n.kind === "dir") {
                          setView(n.path);
                          setSelected(null);
                        }
                      }}
                    >
                      {(box ? r.w > 50 : r.w > 46 && r.h > 18) && (
                        <span className="du-block-label">
                          {n.kind === "rest" ? n.name : n.name}
                          {(box || r.h > 32) && <em>{fmtKb(n.kb)}</em>}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
                <div className="du-infobar">
                  {info ? (
                    <>
                      <span className="du-info-path" title={info.path}>
                        {info.kind === "rest"
                          ? `${info.path} — ${info.name} (below the scan's size floor)`
                          : info.path}
                      </span>
                      <span className="du-info-size">
                        {fmtKb(info.kb)} <span className="du-dim">{pct(info.kb, scan.totalKb)}</span>
                      </span>
                      {selected && selected === info && selected.kind !== "rest" && (
                        <span className="du-info-actions">
                          {selected.kind === "dir" && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setView(selected.path);
                                  setSelected(null);
                                }}
                              >
                                <ZoomIn size={13} /> Open
                              </button>
                              <button
                                type="button"
                                title="Scan only this folder, to see what's inside in finer detail"
                                onClick={() => runScan(selected.path)}
                              >
                                <RefreshCw size={13} /> Scan here
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="du-danger"
                            onClick={() => askDelete([{ path: selected.path, kb: selected.kb }])}
                          >
                            <Trash2 size={13} /> Delete…
                          </button>
                        </span>
                      )}
                    </>
                  ) : (
                    <span className="du-dim">
                      Hover a block for its path · click to select · double-click a folder to open it
                    </span>
                  )}
                </div>
              </div>

              <div className="du-side">
                <div className="du-tabs">
                  <button type="button" className={side === "suggest" ? "active" : ""} onClick={() => setSide("suggest")}>
                    Clean up
                    {openSuggestions.length > 0 && <span className="du-badge">{openSuggestions.length}</span>}
                  </button>
                  <button type="button" className={side === "types" ? "active" : ""} onClick={() => setSide("types")}>
                    File types
                  </button>
                  <button type="button" className={side === "files" ? "active" : ""} onClick={() => setSide("files")}>
                    Biggest files
                  </button>
                </div>

                {side === "suggest" && (
                  <div className="du-list">
                    {openSuggestions.length === 0 ? (
                      <div className="du-dim du-pad">
                        Nothing obvious to clear here. Check the treemap and the biggest files for what's large.
                      </div>
                    ) : (
                      <div className="du-reclaim">
                        About <strong>{fmtKb(reclaimSafe)}</strong> can be cleared safely
                        <span className="du-dim"> (things rebuilt or re-downloaded on demand)</span>
                      </div>
                    )}
                    {openSuggestions.map((s) => (
                      <div key={s.id} className="du-sug">
                        <div className="du-sug-top">
                          <span className={"du-level " + s.info.level}>
                            {s.info.level === "safe" ? "safe" : "review"}
                          </span>
                          <strong>{s.info.title}</strong>
                          <span className="du-sug-size">{fmtKb(s.kb)}</span>
                        </div>
                        <div className="du-sug-path" title={s.path}>
                          {AGGREGATE_KINDS.has(s.kind) ? `everywhere under ${s.path}` : s.path}
                        </div>
                        <div className="du-dim du-sug-why">{s.info.why}</div>
                        <div className="du-sug-actions">
                          {!AGGREGATE_KINDS.has(s.kind) && s.info.action !== "inspect" && (
                            <button
                              type="button"
                              onClick={() => {
                                setView(isInside(s.path, scan.root) ? parentOf(s.path) : scan.root);
                                setSelected(null);
                              }}
                            >
                              Show
                            </button>
                          )}
                          <button
                            type="button"
                            className={s.info.action === "inspect" ? "" : "du-danger"}
                            onClick={() => actOn(s)}
                          >
                            {s.info.action === "delete" && (
                              <>
                                <Trash2 size={13} /> Delete…
                              </>
                            )}
                            {s.info.action === "command" && "Clean…"}
                            {s.info.action === "inspect" && "Look inside"}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {side === "types" && (
                  <div className="du-list">
                    <div className="du-typebar">
                      {categories.map((c) => (
                        <div
                          key={c.cat.key}
                          style={{ width: `${(c.kb / Math.max(1, typesTotal)) * 100}%`, background: c.cat.color }}
                          title={`${c.cat.label}: ${fmtKb(c.kb)}`}
                        />
                      ))}
                    </div>
                    {categories.map((c) => (
                      <div key={c.cat.key} className="du-type">
                        <div className="du-type-top">
                          <span className="du-swatch" style={{ background: c.cat.color }} />
                          <strong>{c.cat.label}</strong>
                          <span className="du-type-size">
                            {fmtKb(c.kb)} <span className="du-dim">{pct(c.kb, typesTotal)}</span>
                          </span>
                        </div>
                        <div className="du-dim du-type-exts">
                          {c.exts
                            .slice(0, 6)
                            .map((e) => `${e.ext === "" ? "(none)" : e.ext === "#" ? ".1 .2…" : "." + e.ext} ${fmtKb(e.kb)}`)
                            .join(" · ")}{" "}
                          · {c.count.toLocaleString()} files
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {side === "files" && (
                  <div className="du-list">
                    {scan.files.slice(0, 150).map((f) => (
                      <div key={f.path} className="du-file">
                        <span
                          className="du-swatch"
                          style={{ background: categoryOfExt(extOfPath(f.path)).color }}
                        />
                        <span className="du-file-path" title={f.path}>
                          <span>{baseName(f.path)}</span>
                          <span className="du-dim">{parentOf(f.path)}</span>
                        </span>
                        <span className="du-file-size">{fmtKb(f.kb)}</span>
                        <button
                          type="button"
                          className="du-icon-btn du-danger"
                          title="Delete this file…"
                          onClick={() => askDelete([f])}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        {pending && (
          <div className="modal-overlay" onMouseDown={() => !busy && setPending(null)}>
            <div className="pw-dialog du-confirm" onMouseDown={(e) => e.stopPropagation()}>
              <div className="pw-dialog-head du-danger-head">
                <Trash2 size={16} />
                <h3>{pending.title}</h3>
              </div>
              <div className="pw-dialog-body">
                <div className="du-confirm-lines">
                  {pending.lines.map((l, i) => (
                    <code key={i}>{l}</code>
                  ))}
                </div>
                <p>
                  About <strong>{fmtKb(pending.kb)}</strong>. This can't be undone.
                </p>
              </div>
              <div className="pw-dialog-buttons">
                <button type="button" disabled={busy} onClick={() => setPending(null)}>
                  Cancel
                </button>
                <button type="button" className="accent-btn du-danger-btn" disabled={busy} onClick={confirmPending}>
                  {busy ? <Loader2 size={14} className="du-spin" /> : <Trash2 size={14} />}
                  {busy ? "Working…" : pending.verb}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default DiskUsage;
