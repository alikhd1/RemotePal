import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Laptop, Lock, Server, Target } from "lucide-react";

interface ForwardInfo {
  id: number;
  sessionId: number;
  localPort: number;
  remoteHost: string;
  remotePort: number;
}

interface SavedForward {
  localPort: number;
  remoteHost: string;
  remotePort: number;
}

interface Props {
  sessionId: number;
  savedConnId?: string;
  /** the SSH server's name, for the diagram */
  serverName: string;
}

function isLoopback(h: string): boolean {
  const x = h.trim().toLowerCase();
  return x === "localhost" || x === "127.0.0.1" || x === "::1" || x.startsWith("127.");
}

/** Where a local (-L) forward's connections enter and where they end up:
 *  this computer → (SSH tunnel) → the SSH server → (plain TCP) → the
 *  destination, as the server reaches it. */
export function ForwardDiagram({
  localPort,
  remoteHost,
  remotePort,
  serverName,
}: {
  localPort: string;
  remoteHost: string;
  remotePort: string;
  serverName: string;
}) {
  const lp = localPort.trim() || "auto";
  const rh = remoteHost.trim() || "localhost";
  const rp = remotePort.trim() || "?";
  const onServer = isLoopback(rh);
  return (
    <div className="fw-diagram">
      <div className="fw-nodes">
        <div className="fw-node">
          <span className="fw-cap">Tunnel entrance</span>
          <div className="fw-box">
            <Laptop size={16} />
            <strong>This computer</strong>
            <span>listens on 127.0.0.1:{lp}</span>
          </div>
        </div>
        <div className="fw-link">
          <span className="fw-cap">
            <Lock size={10} /> SSH tunnel
          </span>
          <div className="fw-arrow solid" />
        </div>
        <div className="fw-node">
          <span className="fw-cap">Tunnel exit</span>
          <div className="fw-box">
            <Server size={16} />
            <strong title={serverName}>{serverName}</strong>
            <span>{onServer ? "is the destination" : "connects onward"}</span>
          </div>
        </div>
        {!onServer && (
          <>
            <div className="fw-link">
              <span className="fw-cap">Plain TCP</span>
              <div className="fw-arrow dashed" />
            </div>
            <div className="fw-node">
              <span className="fw-cap">Destination</span>
              <div className="fw-box">
                <Target size={16} />
                <strong title={rh}>{rh}</strong>
                <span>port {rp}</span>
              </div>
            </div>
          </>
        )}
      </div>
      <p className="fw-explain">
        Connecting to <b>127.0.0.1:{lp}</b> on this computer is the same as connecting to{" "}
        <b>
          {rh}:{rp}
        </b>{" "}
        from {serverName}.
        {onServer
          ? ` ${rh} here means ${serverName} itself, so this reaches a service that only listens on the server.`
          : ` The last hop, from ${serverName} to ${rh}, leaves the encrypted tunnel.`}
      </p>
    </div>
  );
}

function ForwardsPanel({ sessionId, savedConnId, serverName }: Props) {
  const [forwards, setForwards] = useState<ForwardInfo[]>([]);
  const [pinned, setPinned] = useState<SavedForward[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [localPort, setLocalPort] = useState("");
  const [remoteHost, setRemoteHost] = useState("localhost");
  const [remotePort, setRemotePort] = useState("");
  const [starting, setStarting] = useState(false);
  /// the existing forward whose diagram is shown instead of the form's
  const [shown, setShown] = useState<number | null>(null);

  async function refresh() {
    try {
      setForwards(await invoke<ForwardInfo[]>("forwards_list", { sessionId }));
    } catch (err) {
      setError(String(err));
    }
  }

  useEffect(() => {
    refresh();
    if (savedConnId) {
      invoke<{ id: string; forwards: SavedForward[] }[]>("connections_list")
        .then((list) => {
          const conn = list.find((c) => c.id === savedConnId);
          if (conn) setPinned(conn.forwards ?? []);
        })
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  function isPinned(f: ForwardInfo): boolean {
    return pinned.some(
      (p) =>
        p.localPort === f.localPort &&
        p.remoteHost === f.remoteHost &&
        p.remotePort === f.remotePort,
    );
  }

  async function togglePin(f: ForwardInfo) {
    if (!savedConnId) return;
    const next = !isPinned(f);
    try {
      await invoke("forward_pin", {
        connId: savedConnId,
        localPort: f.localPort,
        remoteHost: f.remoteHost,
        remotePort: f.remotePort,
        pinned: next,
      });
      setPinned((prev) => {
        const without = prev.filter(
          (p) =>
            !(
              p.localPort === f.localPort &&
              p.remoteHost === f.remoteHost &&
              p.remotePort === f.remotePort
            ),
        );
        return next
          ? [
              ...without,
              {
                localPort: f.localPort,
                remoteHost: f.remoteHost,
                remotePort: f.remotePort,
              },
            ]
          : without;
      });
    } catch (err) {
      setError(String(err));
    }
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setStarting(true);
    try {
      await invoke<ForwardInfo>("forward_start", {
        sessionId,
        localPort: parseInt(localPort, 10) || 0,
        remoteHost: remoteHost.trim() || "localhost",
        remotePort: parseInt(remotePort, 10),
      });
      setLocalPort("");
      setRemotePort("");
      refresh();
    } catch (err) {
      setError(String(err));
    } finally {
      setStarting(false);
    }
  }

  async function stop(id: number) {
    try {
      await invoke("forward_stop", { id });
      refresh();
    } catch (err) {
      setError(String(err));
    }
  }

  return (
    <div className="forwards-panel">
      <div className="forwards-title">Local port forwards</div>
      <div className="forwards-list">
        {forwards.map((f) => (
          <div
            key={f.id}
            className={"forwards-row" + (shown === f.id ? " shown" : "")}
            title="Show where this forward's connections go"
            onClick={() => setShown(shown === f.id ? null : f.id)}
          >
            <span className="forwards-desc">
              127.0.0.1:{f.localPort} → {f.remoteHost}:{f.remotePort}
            </span>
            <span>
              {savedConnId && (
                <button
                  type="button"
                  className={isPinned(f) ? "fw-pin pinned" : "fw-pin"}
                  title={
                    isPinned(f)
                      ? "Pinned: starts automatically on connect — click to unpin"
                      : "Pin: start automatically when this connection opens"
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePin(f);
                  }}
                >
                  {isPinned(f) ? "★" : "☆"}
                </button>
              )}
              <button
                type="button"
                title="Stop"
                onClick={(e) => {
                  e.stopPropagation();
                  stop(f.id);
                }}
              >
                ×
              </button>
            </span>
          </div>
        ))}
        {forwards.length === 0 && (
          <div className="files-empty">No active forwards</div>
        )}
      </div>
      {(() => {
        const sel = forwards.find((f) => f.id === shown);
        return sel ? (
          <ForwardDiagram
            localPort={String(sel.localPort)}
            remoteHost={sel.remoteHost}
            remotePort={String(sel.remotePort)}
            serverName={serverName}
          />
        ) : (
          <ForwardDiagram
            localPort={localPort}
            remoteHost={remoteHost}
            remotePort={remotePort}
            serverName={serverName}
          />
        );
      })()}
      <form className="forwards-form" onSubmit={add}>
        <input
          className="fw-port"
          value={localPort}
          onChange={(e) => setLocalPort(e.currentTarget.value)}
          onFocus={() => setShown(null)}
          placeholder="local (auto)"
          inputMode="numeric"
        />
        <span>→</span>
        <input
          className="fw-host"
          value={remoteHost}
          onChange={(e) => setRemoteHost(e.currentTarget.value)}
          placeholder="remote host"
        />
        <input
          className="fw-port"
          value={remotePort}
          onChange={(e) => setRemotePort(e.currentTarget.value)}
          placeholder="port"
          inputMode="numeric"
          required
        />
        <button type="submit" disabled={starting}>
          Add
        </button>
      </form>
      {error && <div className="files-error">{error}</div>}
    </div>
  );
}

export default ForwardsPanel;
