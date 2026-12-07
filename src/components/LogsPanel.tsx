import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  FLAG,
  LEVEL,
  logClose,
  logFilter,
  logLine,
  logLines,
  logOpen,
  logPoll,
  logPosition,
  logSearch,
  logSeekTime,
  type LogFound,
  type LogLine,
  type LogSpan,
  type LogStatus,
  type LogView,
} from "@/lib/logs";
import { load, save } from "@/lib/persist";
import { humanSize } from "@/lib/remote";
import { copyText } from "@/lib/session";
import { ErrorStrip, ModuleHeader } from "./ModuleKit";

/**
 * Large log files (CLAUDE.md §9). The file is mmap'd, indexed, searched and
 * filtered in Rust; ANSI colour is parsed there too, by the terminal's own
 * parser. This page shows a window of rows and asks for nothing else.
 *
 * Rows vs lines: a row is a position in what is shown — the file, or a
 * filtered view of it. Each fetched row carries its real line number `n`.
 *
 * Browsers cap an element's height at ~33 M px, and 10 M rows at 18 px is far
 * past that, so past `MAX_PX` the scrollbar maps proportionally onto rows
 * instead of using a spacer of the real height.
 *
 * Layout, top to bottom, each bar 44 px with 28 px controls so edges line up:
 *   header (module standard) · open bar · search bar · filter bar · rows ·
 *   details drawer (when a line is selected) · status bar
 */
const ROW_H = 18;
const MAX_PX = 8_000_000;
const BAR = "flex h-11 shrink-0 items-center gap-2 border-b-hairline border-bezel-500 bg-chassis-800 px-3";
const RECENT_KEY = "logs.recent";
const RECENT_MAX = 8;
/** Following a filtered view re-runs the filter at most this often. */
const REFILTER_MS = 2000;

type Anchor = "top" | "third" | "bottom";

const LEVELS: { bit: number; label: string; on: string }[] = [
  { bit: LEVEL.error, label: "Error", on: "border-red-500 text-red-500" },
  { bit: LEVEL.warn, label: "Warn", on: "border-warn-500 text-warn-500" },
  { bit: LEVEL.info, label: "Info", on: "border-text-mid text-text-hi" },
  { bit: LEVEL.debug, label: "Debug", on: "border-text-mid text-text-hi" },
];

export function LogsPanel({ active }: { active: boolean }) {
  const [path, setPath] = useState("");
  const [recent, setRecent] = useState<string[]>(() => load<string[]>(RECENT_KEY, []));
  const [log, setLog] = useState<LogStatus | null>(null);
  const [view, setView] = useState<LogView | null>(null);
  const [viewSeq, setViewSeq] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [follow, setFollow] = useState(false);
  const [first, setFirst] = useState(0);
  const [rows, setRows] = useState<LogLine[]>([]);
  const [viewH, setViewH] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [jump, setJump] = useState<{ row: number; anchor: Anchor } | null>(null);
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [matchCase, setMatchCase] = useState(false);
  const [onlyMatches, setOnlyMatches] = useState(false);
  const [levels, setLevels] = useState(0);
  const [found, setFound] = useState<LogFound | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [hit, setHit] = useState(0);
  const [goto, setGoto] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const logRef = useRef(log);
  logRef.current = log;
  const refilterAt = useRef(0);
  // The rows on screen, for callbacks that need them without re-creating on
  // every scroll (a callback in the poll effect's deps would reset the timer).
  const rowsRef = useRef<LogLine[]>([]);

  const filtered = view?.filtered ?? false;
  const total = filtered ? (view?.rows ?? 0) : (log?.lines ?? 0);
  // Whole rows that fit. Floor, not ceil: the last row must be fully visible
  // at the bottom, so the deepest `first` is `total - fit`.
  const fit = Math.max(1, Math.floor(viewH / ROW_H));
  const spacer = Math.min(total * ROW_H, MAX_PX);
  const scaled = total * ROW_H > MAX_PX;
  const maxFirst = Math.max(0, total - fit);

  /** First row for a scroll position. O(1). */
  const rowAt = useCallback(
    (top: number, el: HTMLDivElement): number => {
      if (total === 0) return 0;
      if (!scaled) return Math.min(maxFirst, Math.floor(top / ROW_H));
      // The spacer alone sets scrollHeight (the row layer is clipped to the
      // viewport below), so `range` is stable and the bottom maps to maxFirst.
      const range = Math.max(1, el.scrollHeight - el.clientHeight);
      return Math.min(maxFirst, Math.round((top / range) * maxFirst));
    },
    [scaled, total, maxFirst],
  );

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    setFirst(rowAt(el.scrollTop, el));
  };

  // Jumps go through state and run here, after the render that knows the
  // current row count. Calling a scroll helper from an async callback used a
  // stale count and clamped the jump to the old end (the old follow bug).
  useEffect(() => {
    if (!jump) return;
    const el = scroller.current;
    setJump(null);
    if (!el) return;
    const { row, anchor } = jump;
    const want = anchor === "bottom" ? row - fit + 1 : anchor === "third" ? row - Math.floor(fit / 3) : row;
    const target = Math.min(maxFirst, Math.max(0, want));
    el.scrollTop = scaled ? (target / Math.max(1, maxFirst)) * Math.max(1, el.scrollHeight - el.clientHeight) : target * ROW_H;
    setScrollTop(el.scrollTop);
    setFirst(target);
  }, [jump, fit, maxFirst, scaled]);

  /** Bring line `n` into view: its row is `n` unfiltered, else ask Rust. */
  const showLine = useCallback(
    async (n: number, anchor: Anchor = "third") => {
      const l = logRef.current;
      if (!l) return;
      const row = filtered ? await logPosition(l.id, n) : n;
      setJump({ row, anchor });
    },
    [filtered],
  );

  // Fetch what is on screen.
  useEffect(() => {
    if (!log) return;
    let live = true;
    logLines(log.id, first, fit + 2)
      .then((r) => {
        if (!live) return;
        rowsRef.current = r;
        setRows(r);
      })
      .catch((e: unknown) => {
        if (!live) return;
        // Never leave old text under new line numbers.
        rowsRef.current = [];
        setRows([]);
        setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [log, first, fit, viewSeq]);

  // Viewport height.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [log]);

  /** Apply the filter for the current query, options and level chips,
   *  keeping the line at the top of the screen in view. */
  const applyFilter = useCallback(
    async (opts: { levels: number; only: boolean; quiet?: boolean }) => {
      const l = logRef.current;
      if (!l || !l.indexed) return;
      const q = opts.only ? query : "";
      const anchorLine = rowsRef.current[0]?.n ?? 0;
      if (!opts.quiet) setBusy("filtering…");
      try {
        const v = await logFilter(l.id, q, regex, !matchCase, opts.levels);
        refilterAt.current = Date.now();
        setView(v);
        setViewSeq((s) => s + 1);
        if (!opts.quiet) {
          const row = v.filtered ? await logPosition(l.id, anchorLine) : anchorLine;
          setJump({ row, anchor: "top" });
        }
      } catch (e) {
        setError(String(e));
      } finally {
        if (!opts.quiet) setBusy(null);
      }
    },
    [query, regex, matchCase],
  );

  // Index progress and follow. 2 Hz, only while the panel is visible.
  useEffect(() => {
    if (!active || !log || (log.indexed && !follow)) return;
    const t = window.setInterval(() => {
      const l = logRef.current;
      if (!l) return;
      logPoll(l.id, l.path, follow)
        .then((s) => {
          const grew = s.lines !== l.lines || s.size !== l.size;
          if (grew || s.indexed !== l.indexed) setLog(s);
          // A filtered view is a snapshot; keep it current while following,
          // throttled: re-filtering scans the file.
          if (grew && s.indexed && filtered && Date.now() - refilterAt.current > REFILTER_MS) {
            void applyFilter({ levels, only: onlyMatches, quiet: true });
          }
        })
        .catch((e: unknown) => setError(String(e)));
    }, 500);
    return () => window.clearInterval(t);
  }, [active, log, follow, filtered, levels, onlyMatches, applyFilter]);

  // Following: pin to the end whenever the row count changes.
  useEffect(() => {
    if (follow && total > 0) setJump({ row: total - 1, anchor: "bottom" });
  }, [follow, total]);

  // Close the file when the panel goes away.
  useEffect(
    () => () => {
      const l = logRef.current;
      if (l) void logClose(l.id);
    },
    [],
  );

  const remember = (p: string) => {
    const next = [p, ...recent.filter((r) => r !== p)].slice(0, RECENT_MAX);
    setRecent(next);
    save(RECENT_KEY, next);
  };

  const open = async (target = path) => {
    const p = target.trim();
    if (!p) return;
    setError(null);
    setFound(null);
    setSelected(null);
    try {
      // Open the new file before closing the old one, so no render ever holds
      // the id of a closed log ("no open log N" from an in-flight fetch).
      const s = await logOpen(p);
      const old = log;
      setLog(s);
      setView(null);
      setLevels(0);
      setOnlyMatches(false);
      setPath(p);
      remember(p);
      setFirst(0);
      setScrollTop(0);
      if (scroller.current) scroller.current.scrollTop = 0;
      if (old) void logClose(old.id);
    } catch (e) {
      setError(String(e));
    }
  };

  const search = async () => {
    // Rust refuses before the index is complete (it would miss the unindexed
    // rest); the box says "indexing…" until then.
    if (!log || !log.indexed) return;
    if (onlyMatches) {
      await applyFilter({ levels, only: true });
      return;
    }
    if (!query) return;
    setError(null);
    setBusy("searching…");
    try {
      const f = await logSearch(log.id, query, regex, !matchCase);
      setFound(f);
      setHit(0);
      const top = f.lines[0];
      if (top !== undefined) {
        setSelected(null);
        await showLine(top);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const step = (d: number) => {
    if (!found || found.lines.length === 0) return;
    const n = (hit + d + found.lines.length) % found.lines.length;
    setHit(n);
    const line = found.lines[n];
    if (line !== undefined) void showLine(line);
  };

  const toggleLevel = (bit: number) => {
    const next = levels ^ bit;
    setLevels(next);
    void applyFilter({ levels: next, only: onlyMatches });
  };

  const toggleOnly = () => {
    const next = !onlyMatches;
    setOnlyMatches(next);
    setFound(null);
    // Turning it off drops the query from the view; turning it on applies
    // the query only if there is one (otherwise wait for Enter).
    if (!next || query) void applyFilter({ levels, only: next });
  };

  const clearFilter = () => {
    setLevels(0);
    setOnlyMatches(false);
    void applyFilter({ levels: 0, only: false });
  };

  /** "1234" goes to line 1234; anything else is tried as a timestamp. */
  const goTo = async () => {
    const l = logRef.current;
    const g = goto.trim();
    if (!l || !g) return;
    setError(null);
    if (/^\d[\d,_ ]*$/.test(g)) {
      const n = Math.max(1, Math.min(l.lines, Number(g.replace(/[,_ ]/g, ""))));
      setSelected(n - 1);
      await showLine(n - 1);
      return;
    }
    try {
      const n = await logSeekTime(l.id, g);
      if (n === null) {
        setError(`no line stamped at or after "${g}" (ISO 8601, e.g. 2026-12-01 14:30)`);
        return;
      }
      setSelected(n);
      await showLine(n);
    } catch (e) {
      setError(String(e));
    }
  };

  // A changed query or option makes the old result a lie; drop it.
  useEffect(() => setFound(null), [query, regex, matchCase]);

  const onViewKey = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key;
    const sel = selected;
    if (key === "/") {
      e.preventDefault();
      searchBox.current?.focus();
    } else if (key === "n" || key === "N") {
      e.preventDefault();
      step(key === "n" ? 1 : -1);
    } else if (key === "g" || key === "Home") {
      e.preventDefault();
      setJump({ row: 0, anchor: "top" });
    } else if (key === "G" || key === "End") {
      e.preventDefault();
      setJump({ row: total - 1, anchor: "bottom" });
    } else if (key === "Escape") {
      setSelected(null);
    } else if ((key === "ArrowDown" || key === "ArrowUp" || key === "j" || key === "k") && sel !== null) {
      // Move the selection through the rows on screen; at the edge, scroll.
      e.preventDefault();
      const i = rows.findIndex((r) => r.n === sel);
      const d = key === "ArrowDown" || key === "j" ? 1 : -1;
      const next = rows[i + d];
      if (next) {
        setSelected(next.n);
        if (i + d >= fit - 1 || i + d <= 0) setJump({ row: first + i + d, anchor: d > 0 ? "bottom" : "top" });
      } else if (i >= 0) {
        setJump({ row: first + i + d, anchor: d > 0 ? "bottom" : "top" });
      }
    }
  };

  const marked = new Set(found?.lines ?? []);
  const current = found?.lines[hit];
  const literal = !regex && query ? query : "";
  const name = log ? (log.path.split("/").pop() ?? log.path) : "";
  const dir = log ? log.path.slice(0, log.path.length - name.length) : "";
  // Row layer: clipped to the viewport so it never extends scrollHeight
  // (it used to, which made End stop ~fit rows short of the last row).
  const layerTop = scaled ? scrollTop : first * ROW_H;
  const layerH = Math.min(rows.length * ROW_H, scaled ? viewH : viewH + ROW_H);
  // Sized to the longest line number (plus the hit dot), so 10 M lines fit.
  const gutter = `calc(${(log?.lines ?? 0).toLocaleString().length}ch + 28px)`;
  // Fully visible rows, 1-based, for the status bar. Unscaled, read them off
  // the pixel offset: `first` rounds down and was one row early at the end.
  const shownFrom = total ? (scaled ? first + 1 : Math.ceil(scrollTop / ROW_H) + 1) : 0;
  const shownTo = scaled ? Math.min(total, first + fit) : Math.min(total, Math.floor((scrollTop + viewH) / ROW_H));
  const pct = total ? Math.round((shownTo / total) * 100) : 0;
  const counter = !log?.indexed
    ? "indexing…"
    : busy
      ? busy
      : onlyMatches && filtered && query
        ? `${(view?.total ?? 0).toLocaleString()} lines`
        : found
          ? found.total === 0
            ? "no matches"
            : `${(hit + 1).toLocaleString()} of ${found.total.toLocaleString()}`
          : "";

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-chassis-900">
      <ModuleHeader
        title="Logs"
        detail={
          log ? (
            <span title={log.path}>
              <span className="text-text-lo">{dir}</span>
              <span className="text-text-hi">{name}</span>
            </span>
          ) : undefined
        }
        status={log ? (follow ? { tone: "live", text: "following" } : { tone: log.indexed ? "idle" : "warn", text: log.indexed ? "open" : "indexing" }) : null}
      >
        <Toggle on={follow} disabled={!log} onClick={() => setFollow((f) => !f)} title="Follow the end of the file as it grows (handles rotation)">
          <IconFollow /> Follow
        </Toggle>
      </ModuleHeader>

      {/* Open bar */}
      <form
        className={BAR}
        onSubmit={(e) => {
          e.preventDefault();
          void open();
        }}
      >
        <Field icon={<IconFile />}>
          <input
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="Path to a log file, e.g. /var/log/syslog or ~/app.log"
            spellCheck={false}
            list="opspilot-log-recent"
            aria-label="Log file path"
            className="num h-full min-w-0 flex-1 bg-transparent text-small text-text-hi placeholder:text-text-lo focus:outline-none"
          />
          <datalist id="opspilot-log-recent">
            {recent.map((r) => (
              <option key={r} value={r} />
            ))}
          </datalist>
        </Field>
        <button
          type="submit"
          disabled={!path.trim()}
          className="h-7 shrink-0 rounded bg-accent-500 px-4 text-small font-medium text-text-hi transition-colors duration-hover hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Open
        </button>
      </form>

      {log && (
        <>
          {/* Search bar */}
          <form
            className={BAR}
            onSubmit={(e) => {
              e.preventDefault();
              void search();
            }}
          >
            <Field icon={<IconSearch />}>
              <input
                ref={searchBox}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  // Enter searches; once there is a result, Enter / Shift+Enter walk it.
                  if (e.key === "Enter" && !onlyMatches && found && found.lines.length) {
                    e.preventDefault();
                    step(e.shiftKey ? -1 : 1);
                  } else if (e.key === "Escape") {
                    setQuery("");
                    scroller.current?.focus();
                  }
                }}
                placeholder={onlyMatches ? "Show only lines matching…" : regex ? "Regular expression" : "Search this file"}
                spellCheck={false}
                aria-label="Search"
                className="num h-full min-w-0 flex-1 bg-transparent text-small text-text-hi placeholder:text-text-lo focus:outline-none"
              />
              <span className="num shrink-0 text-micro tabular-nums text-text-lo">{counter}</span>
            </Field>
            <div className="flex h-7 shrink-0 overflow-hidden rounded border-hairline border-bezel-500" role="group" aria-label="Search options">
              <Seg on={matchCase} onClick={() => setMatchCase((v) => !v)} title="Match case">
                Aa
              </Seg>
              <Seg on={regex} onClick={() => setRegex((v) => !v)} title="Regular expression">
                .*
              </Seg>
              <Seg on={onlyMatches} onClick={toggleOnly} title="Show only matching lines" last>
                <IconFunnel />
              </Seg>
            </div>
            <div className="flex h-7 shrink-0 gap-1">
              <IconButton label="Previous match (Shift+Enter, N)" disabled={onlyMatches || !found?.lines.length} onClick={() => step(-1)}>
                <IconChevron up />
              </IconButton>
              <IconButton label="Next match (Enter, n)" disabled={onlyMatches || !found?.lines.length} onClick={() => step(1)}>
                <IconChevron />
              </IconButton>
            </div>
          </form>

          {/* Filter bar: severity chips on the left, go-to on the right. */}
          <div className={BAR}>
            <span className="shrink-0 text-micro text-text-lo">Level</span>
            <div className="flex shrink-0 gap-1" role="group" aria-label="Show only these levels">
              {LEVELS.map((lv) => {
                const on = (levels & lv.bit) !== 0;
                return (
                  <button
                    key={lv.bit}
                    type="button"
                    aria-pressed={on}
                    disabled={!log.indexed}
                    onClick={() => toggleLevel(lv.bit)}
                    className={`num h-6 rounded border-hairline px-2 text-micro transition-colors duration-hover disabled:cursor-not-allowed disabled:opacity-40
                      ${on ? `${lv.on} bg-chassis-700` : "border-bezel-500 text-text-mid hover:bg-chassis-700 hover:text-text-hi"}`}
                  >
                    {lv.label}
                  </button>
                );
              })}
            </div>
            {filtered && (
              <>
                <span className="num min-w-0 truncate whitespace-nowrap text-micro tabular-nums text-text-lo" title={view?.truncated ? `The view holds the first ${view.rows.toLocaleString()} matching lines` : undefined}>
                  {view?.truncated
                    ? `first ${view.rows.toLocaleString()} of ${view.total.toLocaleString()} matches`
                    : `${(view?.rows ?? 0).toLocaleString()} of ${log.lines.toLocaleString()} lines`}
                </span>
                <button type="button" onClick={clearFilter} className="shrink-0 text-micro text-accent-500 hover:underline">
                  clear
                </button>
              </>
            )}
            <form
              className="ml-auto flex h-7 w-[300px] min-w-0 shrink"
              onSubmit={(e) => {
                e.preventDefault();
                void goTo();
              }}
            >
              <Field icon={<IconClock />}>
                <input
                  value={goto}
                  onChange={(e) => setGoto(e.target.value)}
                  placeholder="Go to line or time (2026-12-01 14:30)"
                  spellCheck={false}
                  aria-label="Go to line or time"
                  className="num h-full min-w-0 flex-1 bg-transparent text-small text-text-hi placeholder:text-text-lo focus:outline-none"
                />
              </Field>
            </form>
          </div>
        </>
      )}

      <ErrorStrip error={error} onDismiss={() => setError(null)} />

      {!log ? (
        <EmptyState recent={recent} onOpen={(p) => void open(p)} />
      ) : (
        <div
          ref={scroller}
          tabIndex={0}
          role="grid"
          aria-label="Log lines"
          className="relative min-h-0 flex-1 overflow-auto focus:outline-none"
          onScroll={onScroll}
          onKeyDown={onViewKey}
        >
          <div style={{ height: spacer }} />
          {/* Clipped vertically only (`overflow-y: clip` leaves x visible), so
              long lines still scroll sideways while the layer never grows
              scrollHeight. */}
          <div className="num absolute left-0 min-w-full text-small" style={{ top: layerTop, height: layerH, overflowY: "clip", overflowX: "visible" }}>
            {rows.map((row) => {
              const n = row.n;
              const isCur = n === current;
              const isSel = n === selected;
              const isHit = marked.has(n);
              const rowBg = isCur ? "bg-accent-900" : isSel ? "bg-chassis-700" : "bg-chassis-900 group-hover:bg-chassis-800";
              return (
                <div
                  key={n}
                  role="row"
                  aria-selected={isSel}
                  className="group flex w-max min-w-full cursor-default whitespace-pre"
                  style={{ height: ROW_H, lineHeight: `${ROW_H}px` }}
                  onClick={() => setSelected(isSel ? null : n)}
                >
                  {/* Gutter stays put when scrolling sideways. */}
                  <span className={`sticky left-0 z-[1] flex shrink-0 ${rowBg}`}>
                    <span className={`w-[3px] ${isCur ? "bg-accent-500" : isSel ? "bg-text-mid" : ""}`} />
                    <span className="flex select-none items-center justify-end gap-[6px] pl-2 pr-3 tabular-nums text-text-lo" style={{ width: gutter }}>
                      {isHit && !isCur && <span className="h-[5px] w-[5px] rounded-full bg-accent-500" aria-hidden />}
                      {(n + 1).toLocaleString()}
                    </span>
                  </span>
                  <span className={`flex-1 pr-6 text-text-hi ${rowBg}`}>{renderLine(row, literal, !matchCase)}</span>
                </div>
              );
            })}
          </div>
          {total === 0 && log.indexed && <div className="absolute inset-0 flex items-center justify-center text-small text-text-lo">{filtered ? "No lines match this filter." : "This file is empty."}</div>}
        </div>
      )}

      {log && selected !== null && <Details logId={log.id} n={selected} onClose={() => setSelected(null)} onError={setError} />}

      {/* Status bar */}
      {log && (
        <div className="num flex h-6 shrink-0 items-center gap-4 overflow-hidden whitespace-nowrap border-t-hairline border-bezel-500 bg-chassis-800 px-3 text-micro tabular-nums text-text-lo">
          <span>
            {filtered ? "Rows" : "Ln"} {shownFrom.toLocaleString()}–{shownTo.toLocaleString()} of {total.toLocaleString()}
          </span>
          <span>{pct}%</span>
          {filtered && <span className="text-accent-500">filtered</span>}
          {/* The hint gives way first when the bar is narrow. */}
          <span className="ml-auto min-w-0 truncate text-right">/ search · n N next · g G ends · ↑↓ select · Esc close</span>
          <span>{humanSize(log.size)}</span>
          <span>{log.indexed ? "indexed" : "indexing…"}</span>
          {found && found.total > 0 && !onlyMatches && (
            <span>
              {found.truncated ? `first ${found.lines.length.toLocaleString()} shown · ` : ""}
              {found.ms.toFixed(0)} ms
            </span>
          )}
          {filtered && view && <span>{view.ms.toFixed(0)} ms</span>}
        </div>
      )}
    </div>
  );
}

/* ---- details drawer -------------------------------------------------------- */

/**
 * The selected line whole (to 1 MiB; the list cuts at 4 KiB), wrapped, with
 * JSON pretty-printed when the line is or ends in a JSON object.
 */
function Details({ logId, n, onClose, onError }: { logId: number; n: number; onClose: () => void; onError: (e: string) => void }) {
  const [line, setLine] = useState<LogLine | null>(null);
  const [pretty, setPretty] = useState(true);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let live = true;
    setLine(null);
    setCopied(false);
    logLine(logId, n)
      .then((l) => live && setLine(l))
      .catch((e: unknown) => live && onError(String(e)));
    return () => {
      live = false;
    };
  }, [logId, n, onError]);

  const json = line ? splitJson(line.text) : null;
  const copy = () => {
    if (!line) return;
    void copyText(line.text, "clipboard").then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };

  return (
    <div className="flex max-h-[40%] min-h-[120px] shrink-0 flex-col border-t-hairline border-bezel-500 bg-chassis-800">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b-hairline border-bezel-500 px-3">
        <span className="font-condensed uppercase text-eyebrow text-text-hi">Line</span>
        <span className="num text-small tabular-nums text-text-mid">{(n + 1).toLocaleString()}</span>
        {line && <span className="num text-micro text-text-lo">{line.text.length.toLocaleString()} chars</span>}
        <span className="ml-auto flex items-center gap-1">
          {json && (
            <div className="flex h-6 overflow-hidden rounded border-hairline border-bezel-500" role="group" aria-label="Line format">
              <Seg on={pretty} onClick={() => setPretty(true)} title="Pretty-printed JSON" wide>
                JSON
              </Seg>
              <Seg on={!pretty} onClick={() => setPretty(false)} title="The line as written" last wide>
                Raw
              </Seg>
            </div>
          )}
          <button
            type="button"
            onClick={copy}
            disabled={!line}
            className="num h-6 rounded border-hairline border-bezel-500 px-2 text-micro text-text-mid transition-colors duration-hover hover:border-accent-500 hover:text-accent-500 disabled:opacity-40"
          >
            {copied ? "Copied" : "Copy"}
          </button>
          <IconButton label="Close (Esc)" onClick={onClose} small>
            <IconClose />
          </IconButton>
        </span>
      </div>
      <div className="num min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-small text-text-hi">
        {!line ? (
          <span className="text-text-lo">loading…</span>
        ) : json && pretty ? (
          <>
            {json.prefix && <div className="mb-1 text-text-mid">{json.prefix}</div>}
            <JsonView value={json.value} />
          </>
        ) : (
          renderLine(line, "", true)
        )}
      </div>
    </div>
  );
}

/** A JSON object at the start or end of a line (`{...}` or `ts level {...}`). */
function splitJson(text: string): { prefix: string; value: unknown } | null {
  const t = text.trimEnd();
  if (!t.endsWith("}")) return null;
  for (let i = t.indexOf("{"); i !== -1 && i < 200; i = t.indexOf("{", i + 1)) {
    try {
      const value: unknown = JSON.parse(t.slice(i));
      if (value && typeof value === "object") return { prefix: t.slice(0, i).trim(), value };
    } catch {
      // not JSON from here; try the next brace
    }
  }
  return null;
}

/** Pretty JSON with keys, strings and numbers told apart. Display only. */
function JsonView({ value }: { value: unknown }) {
  const out: ReactNode[] = [];
  let k = 0;
  const walk = (v: unknown, indent: string) => {
    if (v === null || typeof v !== "object") {
      const cls = typeof v === "string" ? "text-text-hi" : typeof v === "number" ? "text-accent-500" : "text-text-mid";
      out.push(
        <span key={k++} className={cls}>
          {JSON.stringify(v)}
        </span>,
      );
      return;
    }
    const arr = Array.isArray(v);
    const entries: [string, unknown][] = arr ? (v as unknown[]).map((x, i) => [String(i), x]) : Object.entries(v as Record<string, unknown>);
    if (entries.length === 0) {
      out.push(arr ? "[]" : "{}");
      return;
    }
    out.push(arr ? "[\n" : "{\n");
    entries.forEach(([key, x], i) => {
      out.push(indent + "  ");
      if (!arr)
        out.push(
          <span key={k++} className="text-text-lo">
            {JSON.stringify(key)}
          </span>,
          ": ",
        );
      walk(x, indent + "  ");
      out.push(i < entries.length - 1 ? ",\n" : "\n");
    });
    out.push(indent + (arr ? "]" : "}"));
  };
  walk(value, "");
  return <>{out}</>;
}

/* ---- pieces ---------------------------------------------------------------- */

function EmptyState({ recent, onOpen }: { recent: string[]; onOpen: (p: string) => void }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6">
      <div className="flex w-full max-w-[460px] flex-col items-center gap-3 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded bg-chassis-700 text-text-mid">
          <IconFile size={22} />
        </div>
        <div className="text-base font-medium text-text-hi">Open a log file</div>
        <p className="text-small text-text-mid">
          Files of any size open instantly: the file is mapped, not read, and indexed in the background. Colours, search,
          level filters, time jumps and follow work on the whole file.
        </p>
        {recent.length > 0 && (
          <div className="mt-2 w-full text-left">
            <div className="mb-1 font-condensed uppercase text-eyebrow text-text-lo">Recent</div>
            <ul className="overflow-hidden rounded border-hairline border-bezel-500">
              {recent.map((r) => {
                const base = r.split("/").pop() ?? r;
                return (
                  <li key={r} className="border-b-hairline border-bezel-500 last:border-b-0">
                    <button
                      type="button"
                      onClick={() => onOpen(r)}
                      className="flex h-9 w-full items-center gap-2 px-3 text-left text-text-lo transition-colors duration-hover hover:bg-chassis-800"
                      title={r}
                    >
                      <IconFile />
                      <span className="num text-small text-text-hi">{base}</span>
                      <span className="num min-w-0 flex-1 truncate text-micro text-text-lo">{r.slice(0, r.length - base.length)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function Field({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <label className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded border-hairline border-bezel-500 bg-chassis-900 px-2 text-text-lo transition-colors duration-hover focus-within:border-accent-500">
      {icon}
      {children}
    </label>
  );
}

function Toggle({ on, disabled, onClick, title, children }: { on: boolean; disabled?: boolean; onClick: () => void; title: string; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      onClick={onClick}
      title={title}
      className={`flex h-6 items-center gap-[6px] rounded border-hairline px-3 text-micro transition-colors duration-hover disabled:cursor-not-allowed disabled:opacity-40
        ${on ? "border-accent-500 bg-accent-900 text-accent-500" : "border-bezel-500 text-text-mid hover:border-accent-500 hover:text-accent-500"}`}
    >
      {children}
    </button>
  );
}

function Seg({ on, onClick, title, last, wide, children }: { on: boolean; onClick: () => void; title: string; last?: boolean; wide?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      title={title}
      className={`num flex ${wide ? "px-2" : "w-8"} items-center justify-center text-micro transition-colors duration-hover ${last ? "" : "border-r-hairline border-bezel-500"}
        ${on ? "bg-accent-900 text-accent-500" : "text-text-mid hover:bg-chassis-700 hover:text-text-hi"}`}
    >
      {children}
    </button>
  );
}

function IconButton({ label, disabled, onClick, small, children }: { label: string; disabled?: boolean; onClick: () => void; small?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={`flex ${small ? "h-6 w-6" : "w-7"} items-center justify-center rounded border-hairline border-bezel-500 text-text-mid transition-colors duration-hover hover:border-accent-500 hover:text-accent-500 disabled:cursor-not-allowed disabled:opacity-40`}
    >
      {children}
    </button>
  );
}

/* ---- text ------------------------------------------------------------------ */

/**
 * The level word (first in a line's first 64 chars, the same span core-log
 * filters on) gets the signal colour when the line has no ANSI colour of its
 * own; the rest stays neutral, so an ERROR-heavy file reads as text with
 * flags rather than a wall of red. Cyan is reserved for link state (UI guide
 * §0.2), so INFO stays neutral too. Display only.
 */
const LEVEL_WORD = /\b(FATAL|CRIT(?:ICAL)?|ERROR|ERR|PANIC|WARN(?:ING)?|INFO|NOTICE|DEBUG|TRACE)\b/i;
function levelTone(word: string): string {
  const w = word.toUpperCase();
  if (w.startsWith("FATAL") || w.startsWith("CRIT") || w.startsWith("ERR") || w === "PANIC") return "font-medium text-red-500";
  if (w.startsWith("WARN")) return "font-medium text-warn-500";
  if (w === "INFO" || w === "NOTICE") return "text-text-mid";
  return "text-text-lo";
}

function spanStyle(sp: LogSpan): CSSProperties {
  const f = sp.f ?? 0;
  const st: CSSProperties = {};
  if (sp.fg) st.color = sp.fg;
  if (sp.bg) st.backgroundColor = sp.bg;
  if (f & FLAG.bold) st.fontWeight = 600;
  if (f & FLAG.dim) st.opacity = 0.6;
  if (f & FLAG.italic) st.fontStyle = "italic";
  const deco = [f & FLAG.underline ? "underline" : "", f & FLAG.strike ? "line-through" : ""].filter(Boolean).join(" ");
  if (deco) st.textDecoration = deco;
  return st;
}

/**
 * One line as segments: literal-match marks over ANSI colour (or, without
 * ANSI, the level colour) over plain text. O(line length + spans) per row.
 */
function renderLine(line: LogLine, q: string, ignoreCase: boolean): ReactNode {
  const text = line.text;
  const spans = line.spans ?? [];
  const lv = spans.length === 0 ? LEVEL_WORD.exec(text.slice(0, 64)) : null;
  const ls = lv ? lv.index : -1;
  const le = lv ? lv.index + lv[0].length : -1;
  const marks: [number, number][] = [];
  if (q) {
    const hay = ignoreCase ? text.toLowerCase() : text;
    const needle = ignoreCase ? q.toLowerCase() : q;
    // toLowerCase can change length outside ASCII; only trust it if it did not.
    if (hay.length === text.length) {
      for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) marks.push([i, i + needle.length]);
    }
  }
  if (ls < 0 && marks.length === 0 && spans.length === 0) return text;
  const cuts = new Set<number>([0, text.length]);
  if (ls >= 0) cuts.add(ls).add(le);
  for (const [s, e] of marks) cuts.add(s).add(e);
  for (const sp of spans) cuts.add(sp.s).add(sp.e);
  const at = [...cuts].filter((c) => c <= text.length).sort((x, y) => x - y);
  const out: ReactNode[] = [];
  let si = 0;
  for (let k = 0; k + 1 < at.length; k++) {
    const s = at[k] ?? 0;
    const e = at[k + 1] ?? s;
    if (s === e) continue;
    const piece = text.slice(s, e);
    while (si < spans.length && (spans[si]?.e ?? 0) <= s) si++;
    const sp = spans[si];
    const inSpan = sp !== undefined && sp.s <= s && e <= sp.e;
    if (marks.some(([ms, me]) => s >= ms && e <= me)) {
      out.push(
        <mark key={s} className="rounded-sm bg-accent-500 text-text-hi">
          {piece}
        </mark>,
      );
    } else if (inSpan) {
      out.push(
        <span key={s} style={spanStyle(sp)}>
          {piece}
        </span>,
      );
    } else if (s >= ls && e <= le) {
      out.push(
        <span key={s} className={levelTone(lv?.[1] ?? "")}>
          {piece}
        </span>,
      );
    } else {
      out.push(piece);
    }
  }
  return out;
}

/* ---- icons (inline: no icon dependency for a handful of glyphs) ------------- */

function Svg({ size = 14, children }: { size?: number | undefined; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0">
      {children}
    </svg>
  );
}
const IconFile = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M4 1.75h5l3 3v9.5H4z" />
    <path d="M9 1.75v3h3M6 8h4M6 10.5h4" />
  </Svg>
);
const IconSearch = () => (
  <Svg>
    <circle cx="7" cy="7" r="4.25" />
    <path d="M10.25 10.25 14 14" />
  </Svg>
);
const IconFollow = () => (
  <Svg size={12}>
    <path d="M8 2v10M4 8l4 4 4-4M3 14.25h10" />
  </Svg>
);
const IconChevron = ({ up }: { up?: boolean }) => (
  <Svg>
    <path d={up ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"} />
  </Svg>
);
const IconFunnel = () => (
  <Svg size={13}>
    <path d="M2.25 3h11.5L9.5 8.5v4.25l-3 1.5V8.5z" />
  </Svg>
);
const IconClock = () => (
  <Svg>
    <circle cx="8" cy="8" r="5.75" />
    <path d="M8 5v3.25l2 1.25" />
  </Svg>
);
const IconClose = () => (
  <Svg size={12}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Svg>
);
