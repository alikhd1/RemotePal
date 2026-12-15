// Disk scans live here, not in the Disk dialog, so a scan keeps running
// after the dialog closes and the result is waiting when it reopens. The
// toolbar reads the same store to show a scan in progress or a result
// nobody has looked at yet.

import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { DiskScan } from "./DiskUsage";

export interface ScanJob {
  scanning: boolean;
  /** folder being (or last) scanned */
  path: string;
  startedAt: number;
  result: DiskScan | null;
  /** bumps on every finished scan (not on edits after a delete) */
  seq: number;
  error: string | null;
  /** finished while the dialog was closed */
  unseen: boolean;
  /** file KB counted so far, streamed by the server */
  doneKb: number;
  /** what the scan should reach: the filesystem's used space when
   *  scanning its mount point, else the last scan of the same folder;
   *  0 when there's nothing to go on */
  expectKb: number;
}

const jobs = new Map<number, ScanJob>();
const scanIds = new Map<number, string>();
const viewing = new Set<number>();
const listeners = new Set<() => void>();

function update(id: number, patch: Partial<ScanJob>) {
  const prev: ScanJob = jobs.get(id) ?? {
    scanning: false,
    path: "/",
    startedAt: 0,
    result: null,
    seq: 0,
    error: null,
    unseen: false,
    doneKb: 0,
    expectKb: 0,
  };
  jobs.set(id, { ...prev, ...patch });
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useDiskJob(id: number | undefined): ScanJob | undefined {
  return useSyncExternalStore(subscribe, () =>
    id === undefined ? undefined : jobs.get(id),
  );
}

interface Progress {
  scanId: string;
  doneKb: number;
  totalKb: number;
}

let listening = false;
function listenForProgress() {
  if (listening) return;
  listening = true;
  listen<Progress>("disk-scan-progress", ({ payload }) => {
    for (const [id, scanId] of scanIds) {
      if (scanId !== payload.scanId) continue;
      const job = jobs.get(id);
      update(id, {
        doneKb: payload.doneKb,
        expectKb: payload.totalKb > 0 ? payload.totalKb : job?.expectKb ?? 0,
      });
    }
  }).catch(() => {
    listening = false;
  });
}

/** How far along a running scan is, and the seconds it likely has left.
 *  Both null until there's enough to go on. */
export function scanProgress(
  job: ScanJob,
  now: number,
): { fraction: number | null; etaSec: number | null } {
  if (!job.scanning || job.expectKb <= 0) return { fraction: null, etaSec: null };
  const fraction = Math.min(0.99, job.doneKb / job.expectKb);
  const elapsed = (now - job.startedAt) / 1000;
  // the first seconds and percents are too noisy to extrapolate from
  if (fraction < 0.03 || elapsed < 5) return { fraction, etaSec: null };
  const rate = job.doneKb / elapsed;
  const etaSec = rate > 0 ? Math.max(0, (job.expectKb - job.doneKb) / rate) : null;
  return { fraction, etaSec };
}

/** Date.now(), refreshed every `ms` while `active` (for elapsed/ETA) */
export function useNow(active: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return now;
}

export function fmtEta(sec: number): string {
  if (sec < 10) return "a few seconds left";
  if (sec < 60) return `~${Math.round(sec / 5) * 5}s left`;
  const m = Math.round(sec / 60);
  return m < 60 ? `~${m} min left` : `~${Math.floor(m / 60)}h ${m % 60}m left`;
}

export async function startScan(id: number, path: string, sudo: boolean) {
  if (jobs.get(id)?.scanning) return;
  listenForProgress();
  const p = path.trim() || "/";
  const scanId = `${id}-${Date.now().toString(36)}`;
  scanIds.set(id, scanId);
  const prev = jobs.get(id)?.result;
  update(id, {
    scanning: true,
    path: p,
    startedAt: Date.now(),
    error: null,
    unseen: false,
    doneKb: 0,
    // the server sends a better figure if this is a mount point
    expectKb: prev && prev.root === p ? prev.totalKb : 0,
  });
  try {
    const result = await invoke<DiskScan>("disk_scan", {
      id,
      path: p,
      sudo,
      scanId,
      maxDepth: 12,
    });
    update(id, {
      scanning: false,
      path: result.root,
      result,
      seq: (jobs.get(id)?.seq ?? 0) + 1,
      unseen: !viewing.has(id),
    });
  } catch (e) {
    const msg = String(e);
    update(id, {
      scanning: false,
      error: msg === "cancelled" ? null : msg,
      unseen: msg !== "cancelled" && !viewing.has(id),
    });
  } finally {
    scanIds.delete(id);
  }
}

export function cancelScan(id: number) {
  const scanId = scanIds.get(id);
  if (scanId) invoke("disk_scan_cancel", { scanId }).catch(() => {});
}

/** replace the result after a delete, without counting as a new scan */
export function setScanResult(id: number, result: DiskScan) {
  update(id, { result });
}

export function clearScanError(id: number) {
  update(id, { error: null });
}

/** the dialog is open for this session: results it gets are seen */
export function setViewing(id: number, open: boolean) {
  if (open) {
    viewing.add(id);
    if (jobs.get(id)?.unseen) update(id, { unseen: false });
  } else {
    viewing.delete(id);
  }
}
