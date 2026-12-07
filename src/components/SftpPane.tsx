import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  humanSize,
  humanTime,
  localChmod,
  localHome,
  localList,
  localMkdir,
  localRemove,
  localRename,
  sftpChmod,
  sftpHome,
  sftpList,
  sftpMkdir,
  sftpRemove,
  sftpRename,
  type ConnectionInfo,
  type FsEntry,
} from "@/lib/remote";
import {
  badName,
  crumbs,
  formatOctal,
  freshName,
  joinPath,
  kindLabel,
  modeString,
  parentPath,
  parseOctal,
  sortEntries,
  visibleEntries,
  type Sort,
  type SortKey,
} from "@/lib/fsPane";
import {
  IconArrowLeft,
  IconArrowRight,
  IconArrowUp,
  IconChevronDown,
  IconDots,
  IconFile,
  IconFolder,
  IconLaptop,
  IconLink,
  IconLock,
  IconRefresh,
  IconSearch,
  IconServer,
} from "./icons";
import { osColor } from "./HostsPage";

/**
 * One side of the SFTP view, laid out the way Termius lays it out: the host
 * at the top (click it to switch), back / forward / up and a clickable path,
 * then Name, Date modified, Size and Kind columns, sortable.
 *
 * Click, Ctrl-click and Shift-click select; drag the selection onto the other
 * pane to copy it there, or onto a folder in this pane to move it (the drag
 * itself is run by SftpBrowser, across both panes). Right-click
 * for everything else. Keys: ↑/↓ (Shift extends), Enter opens, Backspace goes
 * up, Delete deletes, F2 renames, Ctrl+A selects all.
 *
 * Virtualised (§6.6), so a directory of 100,000 entries costs the rows on
 * screen. A listing that fails leaves the pane where it was, with the error
 * shown: an unreadable directory must never look like an empty one, because
 * that is how people delete the wrong thing.
 */

export type PaneId = "left" | "right";
export type PaneTarget =
  | { kind: "local"; label: string }
  | { kind: "remote"; conn: ConnectionInfo; label: string; os: string; readOnly: boolean };

export interface DragPayload {
  pane: PaneId;
  dir: string;
  entries: FsEntry[];
}

/** Where a drag over this pane would land: `at` is a folder name, or "" for the pane. */
export interface DropHint {
  at: string;
  denied: string | null;
}

/** What SftpBrowser may ask of a pane when a drag ends on it. */
export interface PaneApi {
  moveInto: (entries: FsEntry[], dir: string) => void;
}

/** Pixels the pointer must travel with the button down before a press is a drag. */
const DRAG_SLOP = 5;

const ROW = 28;
const COLS = "grid-cols-[minmax(150px,1fr)_132px_76px_76px]";

interface Ops {
  home: () => Promise<string>;
  list: (p: string) => Promise<FsEntry[]>;
  mkdir: (p: string) => Promise<void>;
  rename: (a: string, b: string) => Promise<void>;
  remove: (p: string, dir: boolean) => Promise<void>;
  chmod: (p: string, mode: number) => Promise<void>;
}

type MenuItem = { label: string; run: () => void; disabled?: boolean; danger?: boolean; hint?: string } | "sep";

export function SftpPane({
  id,
  target,
  onChangeHost,
  copyTo,
  onCopy,
  onDragStart,
  dropHint,
  register,
  startPath,
  onLocation,
  refreshToken,
}: {
  id: PaneId;
  target: PaneTarget;
  onChangeHost: () => void;
  /** The other pane, as "Copy to …" names it, or why copying there is not possible. */
  copyTo: { label: string; blocked: string | null } | null;
  onCopy: (entries: FsEntry[], fromDir: string) => void;
  /** The pointer moved far enough with a row held: a drag begins. */
  onDragStart: (payload: DragPayload, x: number, y: number) => void;
  /** A drag (from either pane, or the desktop) is over this pane. */
  dropHint: DropHint | null;
  register: (id: PaneId, api: PaneApi | null) => void;
  /** Where this host's pane was last, if it was open before; else the home folder. */
  startPath: string | null;
  onLocation: (path: string) => void;
  refreshToken: number;
}) {
  const side = target.kind;
  const key = target.kind === "remote" ? target.conn.key : "";
  const readOnly = target.kind === "remote" && target.readOnly;

  const ops = useMemo<Ops>(
    () =>
      side === "local"
        ? {
            home: localHome,
            list: async (p) => (await localList(p)).entries,
            mkdir: localMkdir,
            rename: localRename,
            remove: localRemove,
            chmod: localChmod,
          }
        : {
            home: () => sftpHome(key),
            list: async (p) => (await sftpList(key, p)).entries,
            mkdir: (p) => sftpMkdir(key, p),
            rename: (a, b) => sftpRename(key, a, b),
            remove: (p, d) => sftpRemove(key, p, d),
            chmod: (p, m) => sftpChmod(key, p, m),
          },
    [side, key],
  );

  const [path, setPath] = useState("");
  const pathRef = useRef("");
  const [back, setBack] = useState<string[]>([]);
  const [fwd, setFwd] = useState<string[]>([]);
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<Sort>({ key: "name", asc: true });
  const [showHidden, setShowHidden] = useState(false);
  const [sel, setSel] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ mode: "rename"; name: string } | { mode: "new" } | null>(null);
  const [confirm, setConfirm] = useState<FsEntry[] | null>(null);
  const [perms, setPerms] = useState<FsEntry | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [editPath, setEditPath] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const location = useRef(onLocation);
  location.current = onLocation;
  const seq = useRef(0);

  /**
   * List `p`, and only then move there: a failed listing leaves the pane put.
   * "superseded": a later navigation started first and this one was dropped.
   */
  const navigate = useCallback(
    async (p: string, how: "push" | "back" | "fwd" | "stay", keepError = false): Promise<"ok" | "failed" | "superseded"> => {
      const n = ++seq.current;
      setLoading(true);
      try {
        const list = await ops.list(p);
        if (n !== seq.current) return "superseded";
        const prev = pathRef.current;
        if (prev !== p) {
          if (how === "push" && prev) {
            setBack((b) => [...b.slice(-99), prev]);
            setFwd([]);
          } else if (how === "back") {
            setBack((b) => b.slice(0, -1));
            setFwd((f) => [...f, prev]);
          } else if (how === "fwd") {
            setFwd((f) => f.slice(0, -1));
            setBack((b) => [...b, prev]);
          }
          setSel(new Set());
          setFilter("");
          setCursor(null);
          anchor.current = null;
          scrollRef.current?.scrollTo({ top: 0 });
        } else {
          const names = new Set(list.map((e) => e.name));
          setSel((s) => new Set([...s].filter((x) => names.has(x))));
        }
        pathRef.current = p;
        setPath(p);
        setEntries(list);
        if (!keepError) setError(null);
        location.current(p);
        return "ok";
      } catch (e) {
        if (n !== seq.current) return "superseded";
        setError(String(e));
        return "failed";
      } finally {
        if (n === seq.current) setLoading(false);
      }
    },
    [ops],
  );

  /** Re-list in place. After a change, keep that change's error on screen. */
  const refresh = useCallback(
    (keepError = false) => {
      if (pathRef.current) void navigate(pathRef.current, "stay", keepError);
    },
    [navigate],
  );

  const start = useRef(startPath);
  useEffect(() => {
    const home = () =>
      ops
        .home()
        .then((h) => navigate(h, "stay"))
        .catch((e: unknown) => setError(String(e)));
    // A remembered folder that has since gone falls back to home.
    const p = start.current;
    if (p)
      void navigate(p, "stay").then((r) => {
        if (r === "failed") void home();
      });
    else void home();
  }, [ops, navigate]);

  useEffect(() => {
    if (refreshToken) refresh();
  }, [refreshToken, refresh]);

  const rows = useMemo(() => sortEntries(visibleEntries(entries, filter, showHidden), sort), [entries, filter, showHidden, sort]);
  const hidden = useMemo(() => (showHidden ? 0 : entries.filter((e) => e.name.startsWith(".")).length), [entries, showHidden]);
  const selected = useMemo(() => rows.filter((r) => sel.has(r.name)), [rows, sel]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW,
    overscan: 16,
  });

  const join = (name: string) => joinPath(side, path, name);
  const up = parentPath(side, path);

  const open = (e: FsEntry) => {
    if (e.kind === "dir" || e.kind === "symlink") {
      void navigate(join(e.name), "push").then(() => {
        // A link that is not to a folder: say so, in words.
        if (e.kind === "symlink" && pathRef.current !== join(e.name)) {
          setError(`${e.name} is a link to a file, or to something this account cannot open`);
        }
      });
    }
  };

  /** Run a change, then re-list. The error stays on screen; the listing is redone either way. */
  const mutate = async (what: string, f: () => Promise<unknown>) => {
    setBusy(what);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(`${what}: ${String(e)}`);
    } finally {
      setBusy(null);
      refresh(true);
    }
  };

  const commitRename = (from: string, to: string) => {
    setEditing(null);
    const next = to.trim();
    if (next === from || next === "") return;
    const bad = badName(next, side);
    if (bad) return setError(`Rename: ${bad}`);
    if (entries.some((e) => e.name === next)) return setError(`Rename: ${next} already exists here`);
    void mutate(`Rename ${from}`, () => ops.rename(join(from), join(next))).then(() => {
      setSel(new Set([next]));
      setCursor(next);
    });
  };

  const commitNew = (name: string) => {
    setEditing(null);
    const next = name.trim();
    if (next === "") return;
    const bad = badName(next, side);
    if (bad) return setError(`New folder: ${bad}`);
    void mutate(`New folder ${next}`, () => ops.mkdir(join(next))).then(() => {
      setSel(new Set([next]));
      setCursor(next);
    });
  };

  const remove = (list: FsEntry[]) => {
    setConfirm(null);
    void mutate(list.length === 1 ? `Delete ${list[0]?.name ?? ""}` : `Delete ${list.length} items`, async () => {
      // One at a time: a server that refuses one should not leave the rest
      // half-done in an order nobody can predict.
      for (const e of list) await ops.remove(join(e.name), e.kind === "dir");
    });
  };

  const moveInto = (list: FsEntry[], dir: string) => {
    const from = pathRef.current;
    void mutate(`Move into ${dir}`, async () => {
      for (const e of list) await ops.rename(joinPath(side, from, e.name), joinPath(side, dir, e.name));
    });
  };
  const moveRef = useRef(moveInto);
  moveRef.current = moveInto;
  useEffect(() => {
    register(id, { moveInto: (l, d) => moveRef.current(l, d) });
    return () => register(id, null);
  }, [id, register]);

  /* ---- Selection ---------------------------------------------------------- */

  const selectOnly = (name: string) => {
    setSel(new Set([name]));
    anchor.current = name;
    setCursor(name);
  };

  const clickRow = (ev: React.MouseEvent, name: string, index: number) => {
    const a = anchor.current ? rows.findIndex((r) => r.name === anchor.current) : -1;
    if (ev.shiftKey && a !== -1) {
      const [lo, hi] = a < index ? [a, index] : [index, a];
      const range = rows.slice(lo, hi + 1).map((r) => r.name);
      setSel((prev) => (ev.ctrlKey || ev.metaKey ? new Set([...prev, ...range]) : new Set(range)));
      setCursor(name);
    } else if (ev.ctrlKey || ev.metaKey) {
      setSel((prev) => {
        const n = new Set(prev);
        if (n.has(name)) n.delete(name);
        else n.add(name);
        return n;
      });
      anchor.current = name;
      setCursor(name);
    } else {
      selectOnly(name);
    }
  };

  const onListKey = (ev: React.KeyboardEvent) => {
    if (editing || ev.target !== ev.currentTarget) return;
    const i = rows.findIndex((r) => r.name === cursor);
    const moveTo = (j: number) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, j))];
      if (!r) return;
      ev.preventDefault();
      if (ev.shiftKey && anchor.current) {
        const a = rows.findIndex((x) => x.name === anchor.current);
        const k = rows.indexOf(r);
        const [lo, hi] = a < k ? [a, k] : [k, a];
        setSel(new Set(rows.slice(lo, hi + 1).map((x) => x.name)));
        setCursor(r.name);
      } else {
        selectOnly(r.name);
      }
      virtualizer.scrollToIndex(rows.indexOf(r));
    };
    const mod = ev.ctrlKey || ev.metaKey;
    if (ev.key === "ArrowDown") moveTo(i + 1);
    else if (ev.key === "ArrowUp") moveTo(i === -1 ? 0 : i - 1);
    else if (ev.key === "Home") moveTo(0);
    else if (ev.key === "End") moveTo(rows.length - 1);
    else if (ev.key === "PageDown") moveTo(i + 15);
    else if (ev.key === "PageUp") moveTo(i - 15);
    else if (ev.key === "Enter") {
      const r = rows[i];
      if (r) open(r);
    } else if (ev.key === "Backspace" && up) {
      ev.preventDefault();
      void navigate(up, "push");
    } else if (ev.key === "Delete" && selected.length && !readOnly) {
      setConfirm(selected);
    } else if (ev.key === "F2" && selected.length === 1 && !readOnly) {
      setEditing({ mode: "rename", name: selected[0]!.name });
    } else if (mod && ev.key.toLowerCase() === "a") {
      ev.preventDefault();
      setSel(new Set(rows.map((r) => r.name)));
    } else if (ev.key === "Escape") {
      setSel(new Set());
    }
  };

  /* ---- Drag --------------------------------------------------------------- */
  //
  // Pointer events, not HTML5 drag and drop: with Tauri's desktop file drop
  // turned on, WebView2 delivers no in-page drag events at all, and on
  // WebKitGTK a native drag holds a keyboard grab. This pane only notices
  // that a press became a drag; SftpBrowser follows the pointer across both
  // panes and decides where it lands.

  const press = useRef<{ x: number; y: number; name: string } | null>(null);
  const dragStart = useRef(onDragStart);
  dragStart.current = onDragStart;
  const live = useRef({ rows, sel, path });
  live.current = { rows, sel, path };
  useEffect(() => {
    const move = (e: MouseEvent) => {
      const p = press.current;
      if (!p || Math.hypot(e.clientX - p.x, e.clientY - p.y) < DRAG_SLOP) return;
      press.current = null;
      const { rows: rs, sel: sl, path: at } = live.current;
      const list = sl.has(p.name) ? rs.filter((r) => sl.has(r.name)) : rs.filter((r) => r.name === p.name);
      if (list.length) dragStart.current({ pane: id, dir: at, entries: list }, e.clientX, e.clientY);
    };
    const up = () => (press.current = null);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, [id]);

  /* ---- Menus -------------------------------------------------------------- */

  const copyItem = (list: FsEntry[]): MenuItem | null =>
    copyTo
      ? {
          label: `Copy to ${copyTo.label}`,
          run: () => onCopy(list, path),
          disabled: copyTo.blocked !== null || list.length === 0,
          ...(copyTo.blocked ? { hint: copyTo.blocked } : {}),
        }
      : null;

  const paneItems = (): MenuItem[] => [
    { label: "New folder", run: () => setEditing({ mode: "new" }), disabled: readOnly },
    { label: "Refresh", run: () => refresh() },
    { label: "Select all", run: () => setSel(new Set(rows.map((r) => r.name))), disabled: rows.length === 0 },
    "sep",
    { label: showHidden ? "Hide hidden files" : "Show hidden files", run: () => setShowHidden((v) => !v) },
    { label: "Copy current path", run: () => void navigator.clipboard.writeText(path) },
  ];

  const rowItems = (r: FsEntry, list: FsEntry[]): MenuItem[] => {
    const one = list.length === 1;
    const items: MenuItem[] = [];
    if (one && (r.kind === "dir" || r.kind === "symlink")) items.push({ label: "Open", run: () => open(r) });
    const c = copyItem(list);
    if (c) items.push(c);
    items.push(
      "sep",
      { label: "Rename", run: () => setEditing({ mode: "rename", name: r.name }), disabled: !one || readOnly },
      {
        label: "Edit permissions",
        run: () => setPerms(r),
        disabled: !one || readOnly || r.octal === null,
        ...(r.octal === null ? { hint: "this platform has no Unix permission bits" } : {}),
      },
      { label: "Copy path", run: () => void navigator.clipboard.writeText(list.map((x) => join(x.name)).join("\n")) },
      "sep",
      { label: one ? "Delete" : `Delete ${list.length} items`, run: () => setConfirm(list), disabled: readOnly, danger: true },
      "sep",
      ...paneItems(),
    );
    return items;
  };

  const rowMenu = (ev: React.MouseEvent, r: FsEntry) => {
    ev.preventDefault();
    ev.stopPropagation();
    let list = selected;
    if (!sel.has(r.name)) {
      selectOnly(r.name);
      list = [r];
    }
    setMenu({ x: ev.clientX, y: ev.clientY, items: rowItems(r, list) });
  };

  /* ---- Render ------------------------------------------------------------- */

  const segs = crumbs(side, path);
  // Long paths keep the root and the last three segments; the rest is "…".
  const shown = segs.length > 5 ? [segs[0]!, null, ...segs.slice(-3)] : segs;
  const selBytes = selected.reduce((n, e) => n + (e.kind === "dir" ? 0 : e.size), 0);

  const sortBy = (k: SortKey) => setSort((s) => (s.key === k ? { key: k, asc: !s.asc } : { key: k, asc: true }));
  const head = (k: SortKey, label: string, right = false) => (
    <button
      type="button"
      onClick={() => sortBy(k)}
      className={`flex items-center gap-1 truncate hover:text-text-hi ${right ? "justify-end" : ""} ${sort.key === k ? "text-text-mid" : ""}`}
    >
      {label}
      {sort.key === k && <span aria-hidden>{sort.asc ? "▲" : "▼"}</span>}
    </button>
  );

  const paneDrop = dropHint?.at === "" ? dropHint : null;

  return (
    <section
      data-sftp-pane={id}
      aria-label={`${target.label} files`}
      className="relative flex min-w-0 flex-1 select-none flex-col overflow-hidden rounded border-hairline border-bezel-500 bg-chassis-800"
    >
      {/* Host */}
      <div className="flex h-11 shrink-0 items-center gap-2 border-b-hairline border-bezel-500 pl-1 pr-2">
        <button
          type="button"
          onClick={onChangeHost}
          title="Choose another host"
          className="flex min-w-0 items-center gap-2 rounded px-2 py-1 transition-colors duration-hover hover:bg-chassis-700"
        >
          <span
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-text-hi"
            style={{ background: target.kind === "local" ? "var(--chassis-700)" : osColor(target.os) }}
          >
            {target.kind === "local" ? <IconLaptop size={16} /> : <IconServer size={16} />}
          </span>
          <span className="flex min-w-0 flex-col items-start">
            <span className="flex max-w-full items-center gap-1 text-small font-semibold text-text-hi">
              <span className="truncate">{target.label}</span>
              {readOnly && (
                <span className="text-cyan-400" title="Read-only identity: changes are disabled">
                  <IconLock size={12} />
                </span>
              )}
            </span>
            <span className="num max-w-full truncate text-micro text-text-lo">
              {target.kind === "local" ? "this computer" : `${target.conn.user}@${target.conn.host}`}
            </span>
          </span>
          <span className="text-text-lo">
            <IconChevronDown size={12} />
          </span>
        </button>
        <label className="ml-auto flex h-7 w-44 min-w-0 items-center gap-1 rounded border-hairline border-transparent bg-chassis-900 px-2 text-text-lo focus-within:border-accent-500">
          <IconSearch size={12} />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setFilter("");
                e.stopPropagation();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                scrollRef.current?.focus();
              }
            }}
            placeholder="Filter"
            spellCheck={false}
            aria-label="Filter files"
            className="min-w-0 flex-1 bg-transparent text-micro text-text-hi placeholder:text-text-lo focus:outline-none"
          />
        </label>
        <IconBtn
          label="Actions"
          onClick={(e) => {
            const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
            setMenu({ x: b.right - 200, y: b.bottom + 4, items: paneItems() });
          }}
        >
          <IconDots size={14} />
        </IconBtn>
      </div>

      {/* Path */}
      <div className="flex h-9 shrink-0 items-center gap-[2px] border-b-hairline border-bezel-500 px-1">
        <IconBtn label="Back" disabled={!back.length} onClick={() => void navigate(back[back.length - 1]!, "back")}>
          <IconArrowLeft size={14} />
        </IconBtn>
        <IconBtn label="Forward" disabled={!fwd.length} onClick={() => void navigate(fwd[fwd.length - 1]!, "fwd")}>
          <IconArrowRight size={14} />
        </IconBtn>
        <IconBtn label="Up one folder" disabled={!up} onClick={() => up && void navigate(up, "push")}>
          <IconArrowUp size={14} />
        </IconBtn>
        {editPath !== null ? (
          <input
            autoFocus
            value={editPath}
            onChange={(e) => setEditPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const p = editPath.trim();
                setEditPath(null);
                if (p && p !== path) void navigate(p, "push");
              } else if (e.key === "Escape") {
                e.stopPropagation();
                setEditPath(null);
              }
            }}
            onBlur={() => setEditPath(null)}
            spellCheck={false}
            aria-label="Path"
            className="num mx-1 h-7 min-w-0 flex-1 rounded border-hairline border-accent-500 bg-chassis-900 px-2 text-micro text-text-hi focus:outline-none"
          />
        ) : (
          <div
            onClick={(e) => e.target === e.currentTarget && setEditPath(path)}
            title="Click an empty part to type a path"
            className="mx-1 flex h-7 min-w-0 flex-1 cursor-text items-center overflow-hidden rounded bg-chassis-900 px-1"
          >
            {shown.map((c, i) =>
              c === null ? (
                <span key="gap" className="shrink-0 px-1 text-micro text-text-lo">
                  …
                </span>
              ) : (
                <span key={c.path} className="flex min-w-0 items-center">
                  {i > 0 && c.label !== "/" && shown[i - 1]?.label !== "/" && <span className="text-micro text-text-lo">/</span>}
                  <button
                    type="button"
                    onClick={() => c.path !== path && void navigate(c.path, "push")}
                    title={c.path}
                    className={`num truncate rounded px-1 text-micro hover:bg-chassis-700 hover:text-text-hi ${
                      i === shown.length - 1 ? "text-text-hi" : "text-text-mid"
                    }`}
                  >
                    {c.label}
                  </button>
                </span>
              ),
            )}
          </div>
        )}
        <IconBtn label="Refresh" onClick={() => refresh()}>
          <span className={loading ? "animate-spin" : ""}>
            <IconRefresh size={14} />
          </span>
        </IconBtn>
      </div>

      {/* Columns */}
      <div className={`grid ${COLS} h-7 shrink-0 items-center gap-2 border-b-hairline border-bezel-500 px-3 text-micro text-text-lo`}>
        {head("name", "Name")}
        {head("modified", "Date modified")}
        {head("size", "Size", true)}
        {head("kind", "Kind")}
      </div>

      {error && (
        <div role="alert" className="flex shrink-0 items-start gap-2 border-b-hairline border-bezel-500 bg-chassis-900 px-3 py-1 text-micro text-red-500">
          <span className="num min-w-0 flex-1 break-words">{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="Dismiss" className="text-text-lo hover:text-text-hi">
            ×
          </button>
        </div>
      )}

      {/* Files */}
      <div
        ref={scrollRef}
        role="listbox"
        aria-multiselectable
        aria-label={`${target.label}: ${path}`}
        tabIndex={0}
        onKeyDown={onListKey}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget || (e.target as HTMLElement).dataset.blank !== undefined) setSel(new Set());
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, items: paneItems() });
        }}
        className={`relative min-h-0 flex-1 select-none overflow-auto outline-none ${
          paneDrop ? (paneDrop.denied ? "bg-chassis-900" : "bg-accent-900") : ""
        }`}
      >
        {editing?.mode === "new" && (
          <div className={`grid ${COLS} h-[28px] items-center gap-2 px-3`}>
            <span className="flex min-w-0 items-center gap-2">
              <span className="text-accent-500">
                <IconFolder size={15} />
              </span>
              <NameInput
                initial={freshName("New folder", new Set(entries.map((e) => e.name)))}
                onCommit={commitNew}
                onCancel={() => setEditing(null)}
              />
            </span>
          </div>
        )}
        <div data-blank style={{ height: virtualizer.getTotalSize(), position: "relative", minWidth: 440 }}>
          {virtualizer.getVirtualItems().map((v) => {
            const r = rows[v.index];
            if (!r) return null;
            const isSel = sel.has(r.name);
            const isDropTarget = dropHint?.at === r.name;
            const renaming = editing?.mode === "rename" && editing.name === r.name;
            return (
              <div
                key={r.name}
                role="option"
                aria-selected={isSel}
                data-sftp-dir={r.kind === "dir" ? r.name : undefined}
                onMouseDown={(ev) => {
                  if (ev.button !== 0 || renaming) return;
                  // No text selection from a press that may become a drag;
                  // the list still takes focus for the keyboard.
                  ev.preventDefault();
                  scrollRef.current?.focus({ preventScroll: true });
                  press.current = { x: ev.clientX, y: ev.clientY, name: r.name };
                  // A press inside the selection keeps it, so the whole selection drags.
                  if (!(isSel && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey)) clickRow(ev, r.name, v.index);
                }}
                onClick={(ev) => {
                  // Plain click inside a multi-selection narrows it, on release,
                  // so dragging the whole selection still works.
                  if (isSel && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey) selectOnly(r.name);
                }}
                onDoubleClick={() => open(r)}
                onContextMenu={(ev) => rowMenu(ev, r)}
                style={{ position: "absolute", top: 0, left: 0, right: 0, height: ROW, transform: `translateY(${v.start}px)` }}
                className={`grid ${COLS} cursor-default items-center gap-2 px-3 text-small ${
                  isDropTarget
                    ? dropHint?.denied
                      ? "bg-chassis-900 outline outline-1 -outline-offset-1 outline-red-500"
                      : "bg-accent-900 outline outline-1 -outline-offset-1 outline-accent-500"
                    : isSel
                      ? "bg-accent-900 text-text-hi"
                      : cursor === r.name
                        ? "bg-chassis-700"
                        : "hover:bg-chassis-700"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className={r.kind === "dir" ? "text-accent-500" : r.kind === "symlink" ? "text-cyan-400" : "text-text-lo"}>
                    {r.kind === "dir" ? <IconFolder size={15} /> : r.kind === "symlink" ? <IconLink size={15} /> : <IconFile size={15} />}
                  </span>
                  {renaming ? (
                    <NameInput initial={r.name} onCommit={(n) => commitRename(r.name, n)} onCancel={() => setEditing(null)} />
                  ) : (
                    <span className="truncate text-text-hi">{r.name}</span>
                  )}
                </span>
                <span className="num truncate text-micro text-text-lo">{humanTime(r.modified)}</span>
                <span className="num truncate text-right text-micro text-text-mid">{r.kind === "dir" ? "–" : humanSize(r.size)}</span>
                <span className="truncate text-micro text-text-lo">{kindLabel(r)}</span>
              </div>
            );
          })}
        </div>
        {!loading && rows.length === 0 && !error && (
          <p data-blank className="pointer-events-none absolute inset-x-0 top-10 text-center text-small text-text-lo">
            {filter ? `Nothing matches “${filter}”` : entries.length ? "Only hidden files here" : "This folder is empty"}
          </p>
        )}
        {paneDrop && (
          <div className="pointer-events-none sticky bottom-2 mx-auto w-fit rounded border-hairline border-bezel-500 bg-chassis-800 px-3 py-1 text-micro shadow-lg">
            {paneDrop.denied ? (
              <span className="text-red-500">Cannot drop here: {paneDrop.denied}</span>
            ) : (
              <span className="text-text-hi">Drop to copy into {crumbs(side, path).at(-1)?.label ?? path}</span>
            )}
          </div>
        )}
      </div>

      {/* Status */}
      <div className="num flex h-6 shrink-0 items-center gap-3 border-t-hairline border-bezel-500 px-3 text-micro text-text-lo">
        <span>
          {rows.length.toLocaleString()} {rows.length === 1 ? "item" : "items"}
        </span>
        {hidden > 0 && <span>{hidden} hidden</span>}
        {sel.size > 0 && (
          <span className="text-text-mid">
            {sel.size} selected{selBytes > 0 ? ` · ${humanSize(selBytes)}` : ""}
          </span>
        )}
        {selected.length === 1 && (
          <span title="permissions">
            {selected[0]!.permissions}
            {selected[0]!.octal && ` ${selected[0]!.octal}`}
          </span>
        )}
        {busy && <span className="ml-auto truncate text-accent-500">{busy}…</span>}
      </div>

      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}

      {confirm && (
        <Dialog title={confirm.length === 1 ? `Delete ${confirm[0]?.name}?` : `Delete ${confirm.length} items?`} onClose={() => setConfirm(null)}>
          <p className="text-small text-text-mid">
            From <span className="text-text-hi">{target.label}</span>, in <span className="num text-text-hi">{path}</span>.
            {confirm.some((e) => e.kind === "dir") && " Folders are deleted with everything inside them."} This cannot be undone.
          </p>
          {confirm.length > 1 && (
            <ul className="num max-h-32 overflow-auto rounded bg-chassis-800 px-2 py-1 text-micro text-text-mid">
              {confirm.map((e) => (
                <li key={e.name} className="truncate">
                  {e.name}
                  {e.kind === "dir" ? "/" : ""}
                </li>
              ))}
            </ul>
          )}
          <div className="flex justify-end gap-2">
            <DialogButton autoFocus onClick={() => setConfirm(null)}>
              Cancel
            </DialogButton>
            <DialogButton danger onClick={() => remove(confirm)}>
              Delete
            </DialogButton>
          </div>
        </Dialog>
      )}

      {perms && (
        <PermissionsDialog
          entry={perms}
          onClose={() => setPerms(null)}
          onApply={(mode) => {
            const e = perms;
            setPerms(null);
            void mutate(`Permissions of ${e.name}`, () => ops.chmod(join(e.name), mode));
          }}
        />
      )}
    </section>
  );
}

function IconBtn({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: (e: React.MouseEvent) => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-text-mid transition-colors duration-hover
                 hover:bg-chassis-700 hover:text-text-hi disabled:pointer-events-none disabled:opacity-30"
    >
      {children}
    </button>
  );
}

/** Inline name editor for rename and new folder. Enter or leaving commits, Esc cancels. */
function NameInput({ initial, onCommit, onCancel }: { initial: string; onCommit: (v: string) => void; onCancel: () => void }) {
  const [v, setV] = useState(initial);
  const ref = useRef<HTMLInputElement | null>(null);
  const done = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    // Select the name without its extension, as file managers do.
    const dot = initial.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }, [initial]);
  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    if (commit) onCommit(v);
    else onCancel();
  };
  return (
    <input
      ref={ref}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
      }}
      onBlur={() => finish(true)}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      spellCheck={false}
      aria-label="Name"
      className="num h-[22px] min-w-0 flex-1 rounded border-hairline border-accent-500 bg-chassis-900 px-1 text-small text-text-hi focus:outline-none"
    />
  );
}

function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
    });
    el.focus();
  }, [x, y]);
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", down, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);
  // Leading, trailing and doubled separators come from items that were left out.
  const clean = items.filter((it, i, a) => it !== "sep" || (i > 0 && i < a.length - 1 && a[i - 1] !== "sep"));
  return (
    <div
      ref={ref}
      role="menu"
      tabIndex={-1}
      style={pos}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-50 min-w-[200px] rounded border-hairline border-bezel-500 bg-chassis-800 py-1 shadow-lg outline-none"
    >
      {clean.map((it, i) =>
        it === "sep" ? (
          <div key={`sep${i}`} className="my-1 h-px bg-bezel-500" />
        ) : (
          <button
            key={it.label}
            type="button"
            role="menuitem"
            disabled={it.disabled}
            title={it.hint}
            onClick={() => {
              onClose();
              it.run();
            }}
            className={`flex w-full items-center px-3 py-[5px] text-left text-small disabled:opacity-40 enabled:hover:bg-chassis-700 ${
              it.danger ? "text-red-500" : "text-text-hi"
            }`}
          >
            {it.label}
          </button>
        ),
      )}
    </div>
  );
}

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-chassis-900/80 p-6"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div role="dialog" aria-modal aria-label={title} className="flex w-[420px] flex-col gap-3 rounded border-hairline border-bezel-500 bg-chassis-900 p-4 shadow-lg">
        <h2 className="truncate text-base font-semibold text-text-hi">{title}</h2>
        {children}
      </div>
    </div>
  );
}

function DialogButton({
  danger,
  autoFocus,
  disabled,
  onClick,
  children,
}: {
  danger?: boolean;
  autoFocus?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      autoFocus={autoFocus}
      disabled={disabled}
      onClick={onClick}
      className={`h-8 rounded px-4 text-small font-medium transition-colors duration-hover disabled:opacity-40 ${
        danger ? "bg-red-500 text-text-hi hover:brightness-110" : "bg-chassis-700 text-text-hi hover:bg-bezel-500"
      }`}
    >
      {children}
    </button>
  );
}

const WHO = ["Owner", "Group", "Others"] as const;
const WHAT = ["Read", "Write", "Execute"] as const;

function PermissionsDialog({ entry, onClose, onApply }: { entry: FsEntry; onClose: () => void; onApply: (mode: number) => void }) {
  const [mode, setMode] = useState(() => parseOctal(entry.octal ?? "") ?? 0o644);
  const [text, setText] = useState(() => formatOctal(mode));
  const set = (m: number) => {
    setMode(m);
    setText(formatOctal(m));
  };
  const valid = parseOctal(text) !== null;
  return (
    <Dialog title={`Permissions: ${entry.name}`} onClose={onClose}>
      <table className="w-full text-small">
        <thead>
          <tr className="text-micro text-text-lo">
            <th />
            {WHAT.map((w) => (
              <th key={w} className="pb-1 font-normal">
                {w}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {WHO.map((who, wi) => (
            <tr key={who}>
              <td className="py-1 text-text-mid">{who}</td>
              {WHAT.map((what, ti) => {
                const bit = 1 << (8 - (wi * 3 + ti));
                return (
                  <td key={what} className="text-center">
                    <input
                      type="checkbox"
                      aria-label={`${who} ${what}`}
                      checked={(mode & bit) !== 0}
                      onChange={(e) => set(e.target.checked ? mode | bit : mode & ~bit)}
                      className="h-4 w-4 accent-[var(--accent-500)]"
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="flex items-center gap-3">
        <label className="flex items-center gap-2 text-micro text-text-lo">
          Octal
          <input
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              const m = parseOctal(e.target.value);
              if (m !== null) setMode(m);
            }}
            spellCheck={false}
            aria-label="Octal mode"
            className={`num h-7 w-20 rounded border-hairline bg-chassis-800 px-2 text-small text-text-hi focus:outline-none ${
              valid ? "border-bezel-500 focus:border-accent-500" : "border-red-500"
            }`}
          />
        </label>
        <span className="num text-small text-text-mid">{modeString(mode)}</span>
      </div>
      {entry.kind === "dir" && <p className="text-micro text-text-lo">Applies to this folder only, not to what is inside it.</p>}
      <div className="flex justify-end gap-2">
        <DialogButton onClick={onClose}>Cancel</DialogButton>
        <DialogButton disabled={!valid} onClick={() => onApply(mode)}>
          Apply
        </DialogButton>
      </div>
    </Dialog>
  );
}
