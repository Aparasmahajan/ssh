import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { logClose, logLines, logOpen, logPoll, logSearch, type LogFound, type LogStatus } from "@/lib/logs";
import { humanSize } from "@/lib/remote";
import { ErrorStrip, ModuleHeader } from "./ModuleKit";

/**
 * Large log files (CLAUDE.md §9). The file is mmap'd and indexed in Rust;
 * this shows a window of it. Lines are fetched only for what is on screen.
 *
 * Browsers cap an element's height at ~33 M px, and 10 M lines at 18 px is
 * far past that, so past `MAX_PX` the scrollbar maps proportionally onto line
 * numbers instead of using a spacer of the real height.
 *
 * Layout, top to bottom, each bar 44 px with 28 px controls, so edges line up:
 *   header (module standard) · open bar · search bar · lines · status bar
 */
const ROW_H = 18;
const MAX_PX = 8_000_000;
const BAR = "flex shrink-0 items-center gap-2 px-3";

export function LogsPanel({ active }: { active: boolean }) {
  const [path, setPath] = useState("");
  const [log, setLog] = useState<LogStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [follow, setFollow] = useState(false);
  const [first, setFirst] = useState(0);
  const [rows, setRows] = useState<string[]>([]);
  const [viewH, setViewH] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [matchCase, setMatchCase] = useState(false);
  const [found, setFound] = useState<LogFound | null>(null);
  const [searching, setSearching] = useState(false);
  const [hit, setHit] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const logRef = useRef(log);
  logRef.current = log;

  const total = log?.lines ?? 0;
  // Whole rows that fit. Floor, not ceil: the last line must be fully visible
  // at the bottom of the file, so the deepest `first` is `total - fit`.
  const fit = Math.max(1, Math.floor(viewH / ROW_H));
  const spacer = Math.min(total * ROW_H, MAX_PX);
  const scaled = total * ROW_H > MAX_PX;
  const maxFirst = Math.max(0, total - fit);

  /** First line for a scroll position. O(1). */
  const lineAt = useCallback(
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
    setFirst(lineAt(el.scrollTop, el));
  };

  const scrollToLine = useCallback(
    (line: number, anchor: "third" | "bottom" = "third") => {
      const el = scroller.current;
      if (!el) return;
      const target = Math.min(maxFirst, Math.max(0, anchor === "bottom" ? line - fit + 1 : line - Math.floor(fit / 3)));
      el.scrollTop = scaled ? (target / Math.max(1, maxFirst)) * Math.max(1, el.scrollHeight - el.clientHeight) : target * ROW_H;
      setScrollTop(el.scrollTop);
      setFirst(target);
    },
    [fit, maxFirst, scaled],
  );

  // Fetch what is on screen.
  useEffect(() => {
    if (!log) return;
    let live = true;
    logLines(log.id, first, fit + 2)
      .then((r) => live && setRows(r))
      .catch((e: unknown) => {
        if (!live) return;
        // Never leave old text under new line numbers.
        setRows([]);
        setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [log, first, fit]);

  // Viewport height.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [log]);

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
        })
        .catch((e: unknown) => setError(String(e)));
    }, 500);
    return () => window.clearInterval(t);
  }, [active, log, follow]);

  // Following: pin to the end whenever the line count changes. An effect, not
  // a call from the poll callback: that closure holds the previous render's
  // line count, so the jump was clamped to the old end and never moved.
  useEffect(() => {
    if (follow && total > 0) scrollToLine(total - 1, "bottom");
  }, [follow, total, scrollToLine]);

  // Close the file when the panel goes away.
  useEffect(
    () => () => {
      const l = logRef.current;
      if (l) void logClose(l.id);
    },
    [],
  );

  const open = async () => {
    if (!path.trim()) return;
    setError(null);
    setFound(null);
    try {
      // Open the new file before closing the old one, so no render ever holds
      // the id of a closed log ("no open log N" from an in-flight fetch).
      const s = await logOpen(path.trim());
      const old = log;
      setLog(s);
      if (old) void logClose(old.id);
      setFirst(0);
      setScrollTop(0);
      if (scroller.current) scroller.current.scrollTop = 0;
    } catch (e) {
      setError(String(e));
    }
  };

  const search = async () => {
    // Rust refuses a search before the index is complete (it would miss the
    // unindexed rest); the box says "indexing…" until then.
    if (!log || !query || !log.indexed) return;
    setError(null);
    setSearching(true);
    try {
      const f = await logSearch(log.id, query, regex, !matchCase);
      setFound(f);
      setHit(0);
      const top = f.lines[0];
      if (top !== undefined) scrollToLine(top);
    } catch (e) {
      setError(String(e));
    } finally {
      setSearching(false);
    }
  };

  const step = (d: number) => {
    if (!found || found.lines.length === 0) return;
    const n = (hit + d + found.lines.length) % found.lines.length;
    setHit(n);
    const line = found.lines[n];
    if (line !== undefined) scrollToLine(line);
  };

  // A changed query or option makes the old result a lie; drop it.
  useEffect(() => setFound(null), [query, regex, matchCase]);

  const marked = new Set(found?.lines ?? []);
  const current = found?.lines[hit];
  const literal = !regex && query ? query : "";
  const name = log ? log.path.split("/").pop() ?? log.path : "";
  const dir = log ? log.path.slice(0, log.path.length - name.length) : "";
  // Row layer: clipped to the viewport so it never extends scrollHeight
  // (it used to, which made End stop ~fit lines short of the last line).
  const layerTop = scaled ? scrollTop : first * ROW_H;
  const layerH = Math.min(rows.length * ROW_H, scaled ? viewH : viewH + ROW_H);
  // Sized to the longest line number (plus the hit dot), so 10 M lines fit.
  const gutter = `calc(${total.toLocaleString().length}ch + 28px)`;
  // Fully visible lines, 1-based, for the status bar. Unscaled, read them off
  // the pixel offset: `first` rounds down and was one line early at the end.
  const shownFrom = total ? (scaled ? first + 1 : Math.ceil(scrollTop / ROW_H) + 1) : 0;
  const shownTo = scaled ? Math.min(total, first + fit) : Math.min(total, Math.floor((scrollTop + viewH) / ROW_H));
  const pct = total ? Math.round((shownTo / total) * 100) : 0;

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
        className={`${BAR} h-11 border-b-hairline border-bezel-500 bg-chassis-800`}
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
            aria-label="Log file path"
            className="num h-full min-w-0 flex-1 bg-transparent text-small text-text-hi placeholder:text-text-lo focus:outline-none"
          />
        </Field>
        <button
          type="submit"
          disabled={!path.trim()}
          className="h-7 shrink-0 rounded bg-amber-500 px-4 text-small font-medium text-chassis-900 transition-colors duration-hover hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Open
        </button>
      </form>

      {/* Search bar */}
      {log && (
        <form
          className={`${BAR} h-11 border-b-hairline border-bezel-500 bg-chassis-800`}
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
                if (e.key === "Enter" && found && found.lines.length) {
                  e.preventDefault();
                  step(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  setQuery("");
                }
              }}
              placeholder={regex ? "Regular expression" : "Search this file"}
              spellCheck={false}
              aria-label="Search"
              className="num h-full min-w-0 flex-1 bg-transparent text-small text-text-hi placeholder:text-text-lo focus:outline-none"
            />
            <span className="num shrink-0 text-micro tabular-nums text-text-lo">
              {!log.indexed ? "indexing…" : searching ? "searching…" : found ? (found.total === 0 ? "no matches" : `${(hit + 1).toLocaleString()} of ${found.total.toLocaleString()}`) : ""}
            </span>
          </Field>
          <div className="flex h-7 shrink-0 overflow-hidden rounded border-hairline border-bezel-500" role="group" aria-label="Search options">
            <Seg on={matchCase} onClick={() => setMatchCase((v) => !v)} title="Match case">
              Aa
            </Seg>
            <Seg on={regex} onClick={() => setRegex((v) => !v)} title="Regular expression" last>
              .*
            </Seg>
          </div>
          <div className="flex h-7 shrink-0 gap-1">
            <IconButton label="Previous match (Shift+Enter)" disabled={!found?.lines.length} onClick={() => step(-1)}>
              <IconChevron up />
            </IconButton>
            <IconButton label="Next match (Enter)" disabled={!found?.lines.length} onClick={() => step(1)}>
              <IconChevron />
            </IconButton>
          </div>
        </form>
      )}

      <ErrorStrip error={error} onDismiss={() => setError(null)} />

      {!log ? (
        <EmptyState />
      ) : (
        <div ref={scroller} className="relative min-h-0 flex-1 overflow-auto" onScroll={onScroll}>
          <div style={{ height: spacer }} />
          {/* Clipped vertically only (`overflow-y: clip` leaves x visible), so
              long lines still scroll sideways while the layer never grows
              scrollHeight. */}
          <div
            className="num absolute left-0 min-w-full text-small"
            style={{ top: layerTop, height: layerH, overflowY: "clip", overflowX: "visible" }}
          >
            {rows.map((raw, i) => {
              const n = first + i;
              const text = stripAnsi(raw);
              const isCur = n === current;
              const isHit = marked.has(n);
              const rowBg = isCur ? "bg-amber-900" : "bg-chassis-900 group-hover:bg-chassis-800";
              return (
                <div key={n} className="group flex w-max min-w-full whitespace-pre" style={{ height: ROW_H, lineHeight: `${ROW_H}px` }}>
                  {/* Gutter stays put when scrolling sideways. */}
                  <span className={`sticky left-0 z-[1] flex shrink-0 ${rowBg}`}>
                    <span className={`w-[3px] ${isCur ? "bg-amber-500" : ""}`} />
                    <span className="flex select-none items-center justify-end gap-[6px] pl-2 pr-3 tabular-nums text-text-lo" style={{ width: gutter }}>
                      {isHit && !isCur && <span className="h-[5px] w-[5px] rounded-full bg-amber-500" aria-hidden />}
                      {(n + 1).toLocaleString()}
                    </span>
                  </span>
                  <span className={`flex-1 pr-6 text-text-hi ${rowBg}`}>{renderLine(text, literal, !matchCase)}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Status bar */}
      {log && (
        <div className="num flex h-6 shrink-0 items-center gap-4 border-t-hairline border-bezel-500 bg-chassis-800 px-3 text-micro tabular-nums text-text-lo">
          <span>
            Ln {shownFrom.toLocaleString()}–{shownTo.toLocaleString()} of {total.toLocaleString()}
          </span>
          <span>{pct}%</span>
          <span className="ml-auto">{humanSize(log.size)}</span>
          <span>{log.indexed ? "indexed" : "indexing…"}</span>
          {found && found.total > 0 && (
            <span>
              {found.truncated ? `first ${found.lines.length.toLocaleString()} shown · ` : ""}
              {found.ms.toFixed(0)} ms
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/* ---- pieces ---------------------------------------------------------------- */

function EmptyState() {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <div className="flex max-w-[420px] flex-col items-center gap-3 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded bg-chassis-700 text-text-mid">
          <IconFile size={22} />
        </div>
        <div className="text-base font-medium text-text-hi">Open a log file</div>
        <p className="text-small text-text-mid">
          Files of any size open instantly: the file is mapped, not read, and indexed in the background. Search, regex and
          follow work on the whole file.
        </p>
        <div className="mt-1 flex items-center gap-4 text-micro text-text-lo">
          <span>
            <Kbd>Enter</Kbd> open
          </span>
          <span>
            <Kbd>Enter</Kbd> / <Kbd>Shift+Enter</Kbd> next / previous match
          </span>
        </div>
      </div>
    </div>
  );
}

function Field({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <label className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded border-hairline border-bezel-500 bg-chassis-900 px-2 text-text-lo transition-colors duration-hover focus-within:border-amber-500">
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
        ${on ? "border-amber-500 bg-amber-900 text-amber-500" : "border-bezel-500 text-text-mid hover:border-amber-500 hover:text-amber-500"}`}
    >
      {children}
    </button>
  );
}

function Seg({ on, onClick, title, last, children }: { on: boolean; onClick: () => void; title: string; last?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      title={title}
      className={`num flex w-8 items-center justify-center text-micro transition-colors duration-hover ${last ? "" : "border-r-hairline border-bezel-500"}
        ${on ? "bg-amber-900 text-amber-500" : "text-text-mid hover:bg-chassis-700 hover:text-text-hi"}`}
    >
      {children}
    </button>
  );
}

function IconButton({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex w-7 items-center justify-center rounded border-hairline border-bezel-500 text-text-mid transition-colors duration-hover hover:border-amber-500 hover:text-amber-500 disabled:cursor-not-allowed disabled:opacity-40"
    >
      {children}
    </button>
  );
}

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="num rounded border-hairline border-bezel-500 bg-chassis-800 px-[5px] py-[1px] text-text-mid">{children}</kbd>;
}

/* ---- text ------------------------------------------------------------------ */

/**
 * The level word (first one in a line's first 64 chars) gets the signal
 * colour; the rest of the line stays neutral, so an ERROR-heavy file reads as
 * text with flags rather than a wall of red. Cyan is reserved for link state
 * (UI guide §0.2), so INFO stays neutral too. Display only.
 */
const LEVEL = /\b(FATAL|CRIT(?:ICAL)?|ERROR|ERR|WARN(?:ING)?|INFO|DEBUG|TRACE)\b/i;
function levelTone(word: string): string {
  const w = word.toUpperCase();
  if (w.startsWith("FATAL") || w.startsWith("CRIT") || w.startsWith("ERR")) return "font-medium text-red-500";
  if (w.startsWith("WARN")) return "font-medium text-amber-500";
  if (w === "INFO") return "text-text-mid";
  return "text-text-lo";
}

/**
 * Drop ANSI escape sequences so they do not draw as tofu. Colouring them is
 * the terminal parser's job (§9: one implementation), not a second one here.
 */
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
function stripAnsi(s: string): string {
  return s.includes("\x1b") ? s.replace(ANSI, "") : s;
}

/**
 * One line as coloured segments: literal-match marks over the level colour
 * over plain text. O(line length) per visible row.
 */
function renderLine(text: string, q: string, ignoreCase: boolean): ReactNode {
  const lv = LEVEL.exec(text.slice(0, 64));
  const ls = lv ? lv.index : -1;
  const le = lv ? lv.index + lv[0].length : -1;
  const marks: [number, number][] = [];
  if (q) {
    const hay = ignoreCase ? text.toLowerCase() : text;
    const needle = ignoreCase ? q.toLowerCase() : q;
    for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) marks.push([i, i + needle.length]);
  }
  if (ls < 0 && marks.length === 0) return text;
  const cuts = new Set<number>([0, text.length]);
  if (ls >= 0) cuts.add(ls).add(le);
  for (const [s, e] of marks) cuts.add(s).add(e);
  const at = [...cuts].filter((c) => c <= text.length).sort((x, y) => x - y);
  const out: ReactNode[] = [];
  for (let k = 0; k + 1 < at.length; k++) {
    const s = at[k] ?? 0;
    const e = at[k + 1] ?? s;
    if (s === e) continue;
    const piece = text.slice(s, e);
    if (marks.some(([ms, me]) => s >= ms && e <= me)) {
      out.push(<mark key={s} className="rounded-sm bg-amber-500 text-chassis-900">{piece}</mark>);
    } else if (s >= ls && e <= le) {
      out.push(<span key={s} className={levelTone(lv?.[1] ?? "")}>{piece}</span>);
    } else {
      out.push(piece);
    }
  }
  return out;
}

/* ---- icons (inline: no icon dependency for five glyphs) --------------------- */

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
