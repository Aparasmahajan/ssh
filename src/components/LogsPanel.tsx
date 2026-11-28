import { useCallback, useEffect, useRef, useState } from "react";
import { logClose, logLines, logOpen, logPoll, logSearch, type LogFound, type LogStatus } from "@/lib/logs";
import { humanSize } from "@/lib/remote";
import { ErrorStrip, ModuleHeader, PaneMessage, ToolButton } from "./ModuleKit";

/**
 * Large log files (CLAUDE.md §9). The file is mmap'd and indexed in Rust;
 * this shows a window of it. Lines are fetched only for what is on screen.
 *
 * Browsers cap an element's height at ~33 M px, and 10 M lines at 17 px is
 * far past that, so past `MAX_PX` the scrollbar maps proportionally onto line
 * numbers instead of using a spacer of the real height.
 */
const ROW_H = 17;
const MAX_PX = 8_000_000;

export function LogsPanel({ active }: { active: boolean }) {
  const [path, setPath] = useState("");
  const [log, setLog] = useState<LogStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [follow, setFollow] = useState(false);
  const [first, setFirst] = useState(0);
  const [rows, setRows] = useState<string[]>([]);
  const [visible, setVisible] = useState(40);
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [ignoreCase, setIgnoreCase] = useState(true);
  const [found, setFound] = useState<LogFound | null>(null);
  const [hit, setHit] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const logRef = useRef(log);
  logRef.current = log;

  const total = log?.lines ?? 0;
  const spacer = Math.min(total * ROW_H, MAX_PX);
  const scaled = total * ROW_H > MAX_PX;

  /** First line for the current scroll position. */
  const lineAtScroll = useCallback((): number => {
    const el = scroller.current;
    if (!el || total === 0) return 0;
    if (!scaled) return Math.floor(el.scrollTop / ROW_H);
    const range = Math.max(1, el.scrollHeight - el.clientHeight);
    return Math.round((el.scrollTop / range) * Math.max(0, total - visible));
  }, [scaled, total, visible]);

  const scrollToLine = useCallback(
    (line: number) => {
      const el = scroller.current;
      if (!el) return;
      const target = Math.max(0, line - Math.floor(visible / 3));
      el.scrollTop = scaled
        ? (target / Math.max(1, total - visible)) * Math.max(1, el.scrollHeight - el.clientHeight)
        : target * ROW_H;
      setFirst(lineAtScroll());
    },
    [lineAtScroll, scaled, total, visible],
  );

  // Fetch what is on screen.
  useEffect(() => {
    if (!log) return;
    let live = true;
    logLines(log.id, first, visible + 2)
      .then((r) => live && setRows(r))
      .catch((e: unknown) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [log, first, visible]);

  // Rows that fit.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setVisible(Math.max(5, Math.ceil(el.clientHeight / ROW_H))));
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
          // Following: stay pinned to the end as lines arrive.
          if (follow && grew) requestAnimationFrame(() => scrollToLine(s.lines));
        })
        .catch((e: unknown) => setError(String(e)));
    }, 500);
    return () => window.clearInterval(t);
  }, [active, log, follow, scrollToLine]);

  // Close the file when the panel goes away.
  useEffect(
    () => () => {
      const l = logRef.current;
      if (l) void logClose(l.id);
    },
    [],
  );

  const open = async () => {
    setError(null);
    setFound(null);
    try {
      if (log) await logClose(log.id);
      const s = await logOpen(path.trim());
      setLog(s);
      setFirst(0);
      if (scroller.current) scroller.current.scrollTop = 0;
    } catch (e) {
      setError(String(e));
    }
  };

  const search = async () => {
    if (!log) return;
    setError(null);
    try {
      const f = await logSearch(log.id, query, regex, ignoreCase);
      setFound(f);
      setHit(0);
      const top = f.lines[0];
      if (top !== undefined) scrollToLine(top);
    } catch (e) {
      setError(String(e));
    }
  };

  const step = (d: number) => {
    if (!found || found.lines.length === 0) return;
    const n = (hit + d + found.lines.length) % found.lines.length;
    setHit(n);
    const line = found.lines[n];
    if (line !== undefined) scrollToLine(line);
  };

  const marked = new Set(found?.lines ?? []);
  const current = found?.lines[hit];
  const literal = !regex && query ? query : "";

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <ModuleHeader
        title="Logs"
        detail={log ? `${log.path} · ${humanSize(log.size)} · ${log.lines.toLocaleString()} lines${log.indexed ? "" : " (indexing…)"}` : undefined}
        status={log ? { tone: follow ? "live" : "idle", text: follow ? "following" : "open" } : null}
      >
        <ToolButton disabled={!log} onClick={() => setFollow((f) => !f)} title="Follow the end of the file as it grows (handles rotation)">
          {follow ? "stop following" : "follow"}
        </ToolButton>
      </ModuleHeader>
      <form
        className="flex shrink-0 gap-2 border-b-hairline border-bezel-500 px-3 py-2"
        onSubmit={(e) => {
          e.preventDefault();
          void open();
        }}
      >
        <input
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="/var/log/syslog or ~/app.log"
          spellCheck={false}
          className="num min-w-0 flex-1 rounded border-hairline border-bezel-500 bg-chassis-900 px-2 py-[3px] text-small text-text-hi placeholder:text-text-lo focus:border-amber-500 focus:outline-none"
        />
        <ToolButton disabled={!path.trim()} onClick={() => void open()}>
          open
        </ToolButton>
      </form>
      {log && (
        <form
          className="flex shrink-0 items-center gap-2 border-b-hairline border-bezel-500 px-3 py-1 text-micro"
          onSubmit={(e) => {
            e.preventDefault();
            void search();
          }}
        >
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={regex ? "regex" : "search"}
            spellCheck={false}
            className="num min-w-0 flex-1 rounded border-hairline border-bezel-500 bg-chassis-900 px-2 py-[2px] text-small text-text-hi placeholder:text-text-lo focus:border-amber-500 focus:outline-none"
          />
          <label className="flex items-center gap-1 text-text-mid">
            <input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} /> regex
          </label>
          <label className="flex items-center gap-1 text-text-mid">
            <input type="checkbox" checked={ignoreCase} onChange={(e) => setIgnoreCase(e.target.checked)} /> ignore case
          </label>
          {found && (
            <span className="num text-text-lo">
              {found.total === 0
                ? "no matches"
                : `${hit + 1} / ${found.total.toLocaleString()}${found.truncated ? ` (first ${found.lines.length.toLocaleString()})` : ""} · ${found.ms.toFixed(0)} ms`}
            </span>
          )}
          <ToolButton disabled={!found?.lines.length} onClick={() => step(-1)}>
            ↑
          </ToolButton>
          <ToolButton disabled={!found?.lines.length} onClick={() => step(1)}>
            ↓
          </ToolButton>
        </form>
      )}
      <ErrorStrip error={error} onDismiss={() => setError(null)} />
      {!log ? (
        <PaneMessage title="No log open">
          Type a path and press Enter. Files of any size open instantly: the file is mapped, not read, and indexed in
          the background.
        </PaneMessage>
      ) : (
        <div
          ref={scroller}
          className="relative min-h-0 flex-1 overflow-auto bg-chassis-900"
          onScroll={() => setFirst(lineAtScroll())}
        >
          <div style={{ height: spacer }} />
          <div className="num absolute left-0 right-0 text-small" style={{ top: scroller.current?.scrollTop ?? 0 }}>
            {rows.map((text, i) => {
              const n = first + i;
              return (
                <div
                  key={n}
                  className={`flex whitespace-pre ${n === current ? "bg-amber-500/25" : marked.has(n) ? "bg-amber-500/10" : ""}`}
                  style={{ height: ROW_H, lineHeight: `${ROW_H}px` }}
                >
                  <span className="w-[72px] shrink-0 select-none pr-2 text-right text-text-lo">{n + 1}</span>
                  <span className="text-text-hi">{literal ? highlight(text, literal, ignoreCase) : text}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/** Mark occurrences of a literal query. Display only. */
function highlight(text: string, q: string, ignoreCase: boolean) {
  const hay = ignoreCase ? text.toLowerCase() : text;
  const needle = ignoreCase ? q.toLowerCase() : q;
  const out: (string | JSX.Element)[] = [];
  let at = 0;
  for (let i = hay.indexOf(needle); i !== -1 && needle; i = hay.indexOf(needle, i + needle.length)) {
    out.push(text.slice(at, i), <mark key={i} className="bg-amber-500/60 text-text-hi">{text.slice(i, i + needle.length)}</mark>);
    at = i + needle.length;
  }
  out.push(text.slice(at));
  return out;
}
