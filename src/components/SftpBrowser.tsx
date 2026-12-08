import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SftpPane, type DragPayload, type DropHint, type PaneApi, type PaneId, type PaneTarget } from "./SftpPane";
import { TransferList } from "./TransferList";
import { IconLaptop, IconSearch, IconServer } from "./icons";
import { osColor } from "./HostsPage";
import { fuzzyScore, NO_MATCH } from "@/lib/fuzzy";
import { joinPath } from "@/lib/fsPane";
import { IS_DESKTOP } from "@/lib/runtime";
import { sshConnections, transferStart, type ConnectionInfo, type FsEntry } from "@/lib/remote";
import { isReadOnly, openConnectionOf, savedHostFor } from "@/lib/hostConnection";
import type { StoredHost } from "@/lib/workspace";

/**
 * The SFTP view, the way Termius does it: two panes side by side, each opened
 * onto a host you pick (this computer, a live connection, or a saved host,
 * which connects), and files move between them by dragging, or with "Copy to"
 * on the right-click menu. Files dragged in from the desktop upload into the
 * pane they are dropped on. The transfer queue sits underneath.
 *
 * This computer opens on the left. The right starts on the connection it was
 * opened for, or on the host picker; a host sent here later (SFTP on a host
 * card) opens in an empty pane, else on the right.
 *
 * A copy runs between this computer and a server. Server to server would have
 * to pass through here; it is refused with that said, rather than offered and
 * done some slow way the user did not choose.
 */
export function SftpBrowser({
  connection,
  open,
  hosts,
  onConnectHost,
}: {
  connection: ConnectionInfo | null;
  /** A connection to show; `n` changes for each new request. */
  open?: { conn: ConnectionInfo; n: number } | null;
  hosts: StoredHost[];
  /** Connect a saved host through the connect dialog; null if cancelled. */
  onConnectHost: (h: StoredHost) => Promise<ConnectionInfo | null>;
}) {
  const remote = useCallback((c: ConnectionInfo): PaneTarget => remoteTarget(c, hosts), [hosts]);
  const [panes, setPanes] = useState<Record<PaneId, PaneTarget | null>>(() => ({
    left: { kind: "local", label: "Local" },
    right: connection ? remoteTarget(connection, hosts) : null,
  }));
  useEffect(() => {
    if (!open) return;
    setPanes((p) => {
      const side: PaneId = p.right === null || p.left !== null ? "right" : "left";
      return { ...p, [side]: remote(open.conn) };
    });
    // Only a new request, not a refreshed `remote`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open?.n]);
  // Saved hosts load after the tab opens: refresh names, OS tiles and the
  // read-only flag when they arrive or change.
  useEffect(() => {
    setPanes((p) => ({
      left: p.left?.kind === "remote" ? remote(p.left.conn) : p.left,
      right: p.right?.kind === "remote" ? remote(p.right.conn) : p.right,
    }));
  }, [remote]);

  // What a pane showed before "choose another host", so the picker can cancel back to it.
  const before = useRef<Partial<Record<PaneId, PaneTarget>>>({});
  const paths = useRef<Record<PaneId, string>>({ left: "", right: "" });
  /** The last folder per host, so switching back to one returns there. */
  const lastPath = useRef(new Map<string, string>());
  const [refresh, setRefresh] = useState<Record<PaneId, number>>({ left: 0, right: 0 });
  const [status, setStatus] = useState<string | null>(null);
  const [osDrop, setOsDrop] = useState<PaneId | null>(null);

  const other = (p: PaneId): PaneId => (p === "left" ? "right" : "left");

  /** Why files cannot go from `from` to the other pane, or null. */
  const blocked = (from: PaneId): string | null => {
    const a = panes[from];
    const b = panes[other(from)];
    if (!a || !b) return "choose a host on the other side first";
    if (a.kind === "local" && b.kind === "local") return "both sides are this computer";
    if (a.kind === "remote" && b.kind === "remote") return "server to server is not supported: copy to Local first";
    if (b.kind === "remote" && b.readOnly) return `${b.label} uses a read-only identity`;
    return null;
  };

  /** Why `p` cannot land in `pane`, or null. */
  const denied = (p: DragPayload, pane: PaneId): string | null => {
    if (p.pane !== pane) return blocked(p.pane);
    const t = panes[pane];
    return t?.kind === "remote" && t.readOnly ? "this identity is read-only" : null;
  };

  const copy = (from: PaneId, entries: FsEntry[], fromDir: string, toDir?: string) => {
    const a = panes[from];
    const b = panes[other(from)];
    const why = blocked(from);
    if (why || !a || !b) return setStatus(why);
    const dest = toDir ?? paths.current[other(from)];
    if (!dest) return setStatus("the other side has not finished opening");
    setStatus(null);
    for (const e of entries) {
      const job =
        a.kind === "local" && b.kind === "remote"
          ? transferStart(b.conn.key, "upload", joinPath("local", fromDir, e.name), dest)
          : a.kind === "remote" && b.kind === "local"
            ? transferStart(a.conn.key, "download", joinPath("remote", fromDir, e.name), dest)
            : null;
      job?.catch((err: unknown) => setStatus(`${e.name}: ${String(err)}`));
    }
  };

  const bumpAll = useCallback(() => setRefresh((r) => ({ left: r.left + 1, right: r.right + 1 })), []);

  /* ---- Dragging between and within panes ---------------------------------- */
  //
  // A pane reports that a press became a drag; from then on this follows the
  // pointer over both panes and decides where it lands. Escape cancels.
  const apis = useRef<Partial<Record<PaneId, PaneApi>>>({});
  const register = useCallback((id: PaneId, api: PaneApi | null) => {
    if (api) apis.current[id] = api;
    else delete apis.current[id];
  }, []);
  type Over = { pane: PaneId; dir: string | null };
  const [drag, setDrag] = useState<{ p: DragPayload; x: number; y: number; over: Over | null } | null>(null);
  const dragging = drag !== null;
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const finish = useRef<(p: DragPayload, over: Over | null) => void>(() => undefined);
  finish.current = (p, over) => {
    if (!over || denied(p, over.pane)) return;
    const base = paths.current[over.pane];
    const side = panes[over.pane]?.kind ?? "local";
    const toDir = over.dir ? joinPath(side, base, over.dir) : base;
    if (over.pane === p.pane) apis.current[over.pane]?.moveInto(p.entries, toDir);
    else copy(p.pane, p.entries, p.dir, toDir);
  };
  useEffect(() => {
    if (!dragging) return;
    const hit = (p: DragPayload, x: number, y: number): Over | null => {
      const el = document.elementFromPoint(x, y);
      const pane = el?.closest<HTMLElement>("[data-sftp-pane]")?.dataset.sftpPane as PaneId | undefined;
      if (!pane) return null;
      const dir = el?.closest<HTMLElement>("[data-sftp-dir]")?.dataset.sftpDir ?? null;
      // Within its own pane a drag lands only on another folder.
      if (pane === p.pane && (dir === null || p.entries.some((e) => e.name === dir))) return null;
      return { pane, dir };
    };
    const move = (e: MouseEvent) => {
      e.preventDefault();
      setDrag((d) => d && { ...d, x: e.clientX, y: e.clientY, over: hit(d.p, e.clientX, e.clientY) });
    };
    // Read from a ref, not inside a state updater: StrictMode runs updaters
    // twice, and a drop must copy once.
    const up = (e: MouseEvent) => {
      const d = dragRef.current;
      setDrag(null);
      if (d) finish.current(d.p, hit(d.p, e.clientX, e.clientY));
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setDrag(null);
      }
    };
    const body = document.body.style;
    const prevSelect = body.userSelect;
    body.userSelect = "none";
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    window.addEventListener("keydown", key, true);
    return () => {
      body.userSelect = prevSelect;
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("keydown", key, true);
    };
  }, [dragging]);

  /* ---- Files dragged in from the desktop ------------------------------------ */
  //
  // The webview never sees a desktop file drop as an HTML drop: Tauri takes
  // it and reports paths and a window position. Find the pane (and folder)
  // under that point and upload there.
  const panesRef = useRef(panes);
  panesRef.current = panes;
  useEffect(() => {
    if (!IS_DESKTOP) return;
    let unlisten: (() => void) | null = null;
    let live = true;
    const at = (x: number, y: number) => {
      const el = document.elementFromPoint(x / devicePixelRatio, y / devicePixelRatio);
      const pane = el?.closest<HTMLElement>("[data-sftp-pane]")?.dataset.sftpPane as PaneId | undefined;
      const dir = el?.closest<HTMLElement>("[data-sftp-dir]")?.dataset.sftpDir;
      return { pane, dir };
    };
    void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) =>
      getCurrentWebview()
        .onDragDropEvent((ev) => {
          const p = ev.payload;
          if (p.type === "leave") return setOsDrop(null);
          const { pane, dir } = at(p.position.x, p.position.y);
          const t = pane ? panesRef.current[pane] : null;
          if (p.type === "over" || p.type === "enter") return setOsDrop(t ? pane ?? null : null);
          setOsDrop(null);
          if (!pane || !t) return;
          if (t.kind === "local") return setStatus("those files are already on this computer");
          if (t.readOnly) return setStatus(`${t.label} uses a read-only identity`);
          const base = paths.current[pane];
          const dest = dir ? joinPath("remote", base, dir) : base;
          setStatus(null);
          for (const src of p.paths) {
            transferStart(t.conn.key, "upload", src, dest).catch((err: unknown) => setStatus(String(err)));
          }
        })
        .then((u) => {
          if (live) unlisten = u;
          else u();
        }),
    );
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  const keys = useMemo(
    () => [...new Set([panes.left, panes.right].flatMap((p) => (p?.kind === "remote" ? [p.conn.key] : [])))],
    [panes],
  );

  const hintFor = (id: PaneId): DropHint | null => {
    if (drag?.over?.pane === id) return { at: drag.over.dir ?? "", denied: denied(drag.p, id) };
    if (osDrop === id) {
      const t = panes[id];
      const why = t?.kind === "local" ? "those files are already on this computer" : t?.readOnly ? "this identity is read-only" : null;
      return { at: "", denied: why };
    }
    return null;
  };

  const pane = (id: PaneId) => {
    const t = panes[id];
    if (!t) {
      return (
        <HostPicker
          hosts={hosts}
          {...(before.current[id]
            ? {
                onCancel: () => {
                  const back = before.current[id] ?? null;
                  delete before.current[id];
                  setPanes((p) => ({ ...p, [id]: back }));
                },
              }
            : {})}
          onPick={async (pick) => {
            delete before.current[id];
            if (pick === "local") return setPanes((p) => ({ ...p, [id]: { kind: "local", label: "Local" } }));
            if ("key" in pick) return setPanes((p) => ({ ...p, [id]: remote(pick) }));
            // A saved host that is already connected opens on that
            // connection (§8.1: a channel, not a handshake).
            const c = (await openConnectionOf(pick, hosts)) ?? (await onConnectHost(pick));
            if (c) setPanes((p) => ({ ...p, [id]: remote(c) }));
          }}
        />
      );
    }
    const peer = panes[other(id)];
    return (
      <SftpPane
        // A new host is a new pane: history, selection and sort start over.
        key={hostKey(t)}
        id={id}
        target={t}
        onChangeHost={() => {
          before.current[id] = t;
          setPanes((p) => ({ ...p, [id]: null }));
        }}
        copyTo={peer ? { label: peer.label, blocked: blocked(id) } : null}
        onCopy={(entries, fromDir) => copy(id, entries, fromDir)}
        onDragStart={(p, x, y) => setDrag({ p, x, y, over: null })}
        dropHint={hintFor(id)}
        register={register}
        startPath={lastPath.current.get(hostKey(t)) ?? null}
        onLocation={(p) => {
          paths.current[id] = p;
          lastPath.current.set(hostKey(t), p);
        }}
        refreshToken={refresh[id]}
      />
    );
  };

  return (
    <section data-testid="sftp-browser" className="flex min-h-0 flex-1 flex-col overflow-hidden bg-chassis-900">
      <div className="flex min-h-0 flex-1 gap-2 p-2">
        {pane("left")}
        {pane("right")}
      </div>

      <TransferList keys={keys} onFinished={bumpAll} />

      {drag && <DragLabel p={drag.p} x={drag.x} y={drag.y} denied={drag.over ? denied(drag.p, drag.over.pane) : null} move={drag.over?.pane === drag.p.pane} />}

      {status && (
        <div role="status" className="flex h-7 shrink-0 items-center gap-2 border-t-hairline border-bezel-500 bg-chassis-800 px-3">
          <span className="num min-w-0 flex-1 truncate text-micro text-warn-500">{status}</span>
          <button type="button" onClick={() => setStatus(null)} aria-label="Dismiss" className="text-micro text-text-lo hover:text-text-hi">
            ×
          </button>
        </div>
      )}
    </section>
  );
}

const hostKey = (t: PaneTarget) => (t.kind === "local" ? "local" : t.conn.key);

/** A live connection as a pane target, named after its saved host when there is one. */
function remoteTarget(c: ConnectionInfo, hosts: StoredHost[]): PaneTarget {
  const h = savedHostFor(c, hosts);
  return {
    kind: "remote",
    conn: c,
    label: h?.name || `${c.user}@${c.host}`,
    os: h?.os ?? "",
    // Any saved identity that claims this connection being read-only is
    // enough: losing the flag is the failure that matters.
    readOnly: isReadOnly(c, hosts),
  };
}

/**
 * What an empty pane shows: pick this computer, a connection already open, or
 * a saved host (which goes through the connect dialog).
 */
function HostPicker({
  hosts,
  onPick,
  onCancel,
}: {
  hosts: StoredHost[];
  onPick: (p: "local" | ConnectionInfo | StoredHost) => Promise<void> | void;
  /** Back to the host this pane had. */
  onCancel?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [live, setLive] = useState<ConnectionInfo[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void sshConnections()
      .then(setLive)
      .catch(() => setLive([]));
  }, []);

  const q = query.trim().toLowerCase();
  const match = (s: string) => !q || fuzzyScore(s, s.toLowerCase(), q) !== NO_MATCH;
  const rank = <T,>(list: T[], text: (t: T) => string) =>
    q
      ? list
          .map((t) => ({ t, s: fuzzyScore(text(t), text(t).toLowerCase(), q) }))
          .filter((x) => x.s !== NO_MATCH)
          .sort((a, b) => b.s - a.s)
          .map((x) => x.t)
      : list;

  const connected = rank(live, (c) => `${savedHostFor(c, hosts)?.name ?? ""} ${c.user}@${c.host}`);
  const saved = rank(hosts, (h) => `${h.name} ${h.address}`);
  const showLocal = match("local this computer");

  const pick = async (p: "local" | ConnectionInfo | StoredHost) => {
    setBusy(true);
    try {
      await onPick(p);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex min-w-0 flex-1 flex-col overflow-hidden rounded border-hairline border-bezel-500 bg-chassis-800" aria-label="Select a host">
      <div className="flex shrink-0 flex-col gap-3 border-b-hairline border-bezel-500 p-4">
        <div className="flex items-center">
          <h2 className="text-base font-semibold text-text-hi">Select a host</h2>
          {onCancel && (
            <button type="button" onClick={onCancel} className="ml-auto rounded px-2 py-1 text-small text-text-mid hover:bg-chassis-700 hover:text-text-hi">
              Cancel
            </button>
          )}
        </div>
        <label className="flex h-9 items-center gap-2 rounded border-hairline border-transparent bg-chassis-700 px-3 text-text-lo focus-within:border-accent-500">
          <IconSearch size={14} />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && onCancel) {
                e.stopPropagation();
                onCancel();
              }
            }}
            placeholder="Search hosts"
            spellCheck={false}
            aria-label="Search hosts"
            className="min-w-0 flex-1 bg-transparent text-small text-text-hi placeholder:text-text-mid focus:outline-none"
          />
        </label>
      </div>
      <div className={`min-h-0 flex-1 overflow-auto p-2 ${busy ? "pointer-events-none opacity-60" : ""}`}>
        {showLocal && (
          <PickRow icon={<IconLaptop size={18} />} tile="var(--chassis-700)" title="Local" sub="this computer" onClick={() => void pick("local")} />
        )}
        {connected.length > 0 && <Heading>Connected</Heading>}
        {connected.map((c) => {
          const h = savedHostFor(c, hosts);
          return (
            <PickRow
              key={c.key}
              icon={<IconServer size={18} />}
              tile={osColor(h?.os ?? "")}
              title={h?.name || c.host}
              sub={`${c.user}@${c.host}${c.port !== 22 ? `:${c.port}` : ""} · ${c.identity}`}
              live
              onClick={() => void pick(c)}
            />
          );
        })}
        {saved.length > 0 && <Heading>Saved hosts</Heading>}
        {saved.map((h) => (
          <PickRow
            key={h.id}
            icon={<IconServer size={18} />}
            tile={osColor(h.os)}
            title={h.name || h.address}
            sub={`${h.identities[0]?.user ? `${h.identities[0].user}@` : ""}${h.address}${h.port !== 22 ? `:${h.port}` : ""}`}
            onClick={() => void pick(h)}
          />
        ))}
        {!showLocal && connected.length === 0 && saved.length === 0 && (
          <p className="py-6 text-center text-small text-text-lo">No host matches “{query.trim()}”.</p>
        )}
      </div>
    </section>
  );
}

function Heading({ children }: { children: string }) {
  return <h3 className="px-2 pb-1 pt-3 font-condensed uppercase text-eyebrow text-text-lo">{children}</h3>;
}

function PickRow({
  icon,
  tile,
  title,
  sub,
  live,
  onClick,
}: {
  icon: React.ReactNode;
  tile: string;
  title: string;
  sub: string;
  live?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-3 rounded px-2 py-2 text-left transition-colors duration-hover hover:bg-chassis-700"
    >
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded text-text-hi" style={{ background: tile }}>
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-small font-semibold text-text-hi">{title}</span>
        <span className="num truncate text-micro text-text-lo">{sub}</span>
      </span>
      {live && <span className="h-2 w-2 shrink-0 rounded-full bg-cyan-400" title="connected" />}
    </button>
  );
}

/** What follows the pointer during a drag: the name, or a count. */
function DragLabel({ p, x, y, denied, move }: { p: DragPayload; x: number; y: number; denied: string | null; move: boolean }) {
  const what = p.entries.length === 1 ? (p.entries[0]?.name ?? "") : `${p.entries.length} items`;
  return (
    <div
      style={{ left: x + 14, top: y + 10 }}
      className="pointer-events-none fixed z-50 flex max-w-[280px] items-center gap-2 rounded border-hairline border-bezel-500 bg-chassis-800 px-2 py-1 text-small shadow-lg"
    >
      <span className="truncate text-text-hi">{what}</span>
      {denied ? (
        <span className="shrink-0 text-micro text-red-500">✕</span>
      ) : (
        <span className="shrink-0 text-micro text-accent-500">{move ? "move" : "copy"}</span>
      )}
    </div>
  );
}
