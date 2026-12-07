import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { MAX_MATCHES, clearPaint, collectText, matchText, paint, rectVisible, revealRange, toRanges } from "@/lib/find";
import { CHORD, IS_APPLE, chordHint, inTerminal, isAppChord, keyIs } from "@/lib/platform";
import { useFind } from "@/state/find";

/**
 * Find in page, like a browser's Ctrl+F (lib/find.ts does the matching).
 *
 * Keys: Ctrl+F outside a terminal (inside one, Ctrl+F is the shell's
 * forward-char), Ctrl+Shift+F anywhere (⌘F on macOS); Enter / Shift+Enter or
 * F3 / Shift+F3 for next / previous; Esc closes and gives focus back.
 *
 * It sits in the tab-strip row, top right, so it does not cover a terminal:
 * a native GPU pane under an overlay drops to its canvas path. It is still
 * marked `data-overlay` so that happens correctly if a narrow layout makes
 * it overlap.
 */

/** Re-search after the page changes (a re-render, a virtualised list
 *  scrolling), at most this often. */
const RESCAN_MS = 150;

export function FindBar() {
  const { open, query, matchCase, focusSeq, show, hide, setQuery, toggleCase } = useFind();
  const bar = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const ranges = useRef<Range[]>([]);
  const cur = useRef(-1);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [count, setCount] = useState(0);
  const [index, setIndex] = useState(-1);

  const setCurrent = (i: number) => {
    cur.current = i;
    setIndex(i);
    paint(ranges.current, ranges.current[i] ?? null);
  };

  /** Search the page. `keep` holds the current match (a rescan after the
   *  page changed); otherwise start from the first match on screen, as a
   *  browser does, and bring it into view. O(text on the page). */
  const run = useCallback((keep: boolean) => {
    const st = useFind.getState();
    if (!st.open) return;
    const before = ranges.current[cur.current];
    const { nodes, pieces } = collectText(document.body, (el) => el === bar.current || el.getAttribute("aria-label") === "Terminal");
    const rs = toRanges(nodes, matchText(pieces, st.query, st.matchCase));
    ranges.current = rs;
    setCount(rs.length);
    let i = -1;
    if (rs.length > 0) {
      if (keep) {
        // The same match, not the same index: a virtualised list re-renders
        // around the match just revealed, and matches before it come and go.
        // React keeps a keyed row's text nodes, so look for the same node and
        // offset; failing that, the first match at or after where it was.
        i = Math.min(Math.max(cur.current, 0), rs.length - 1);
        if (before) {
          const same = rs.findIndex((r) => r.startContainer === before.startContainer && r.startOffset === before.startOffset);
          if (same >= 0) {
            i = same;
          } else if (before.startContainer.isConnected) {
            const next = rs.findIndex((r) => r.compareBoundaryPoints(Range.START_TO_START, before) >= 0);
            if (next >= 0) i = next;
          }
        }
      } else {
        // The first match already on screen; checking rects is the costly
        // part, so only the first few hundred.
        i = 0;
        for (let k = 0; k < Math.min(rs.length, 300); k++) {
          const r = rs[k];
          const el = r?.startContainer.parentElement;
          if (r && el && rectVisible(el, r.getBoundingClientRect())) {
            i = k;
            break;
          }
        }
      }
    }
    cur.current = i;
    setIndex(i);
    paint(rs, rs[i] ?? null);
    const r = rs[i];
    if (!keep && r) revealRange(r);
  }, []);

  const step = useCallback(
    (d: number) => {
      // A re-render may have replaced the nodes since the last scan.
      if (ranges.current.some((r) => !r.startContainer.isConnected)) run(true);
      const n = ranges.current.length;
      if (n === 0) return;
      const i = (cur.current + d + n) % n;
      setCurrent(i);
      const r = ranges.current[i];
      if (r) revealRange(r);
    },
    [run],
  );

  // Keys that open the bar or walk it from anywhere in the app.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const inBar = bar.current?.contains(e.target as Node) ?? false;
      const plainCtrlF = !IS_APPLE && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && keyIs(e, "f") && !inTerminal(e.target);
      if (isAppChord(e, CHORD.find) || plainCtrlF) {
        e.preventDefault();
        // stopPropagation as well: a focused terminal would otherwise get
        // Ctrl+Shift+F's byte too.
        e.stopPropagation();
        if (!inBar && document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
          returnFocus.current = document.activeElement;
        }
        // Like a browser: a short selection on the page becomes the query.
        const sel = window.getSelection()?.toString() ?? "";
        const prefill = !inBar && sel && sel.length <= 200 && !sel.includes("\n") ? sel : undefined;
        show(prefill);
        return;
      }
      if (!useFind.getState().open) return;
      if (e.key === "F3" && !inTerminal(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        step(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [show, step]);

  // Focus and select the field on every request to show it.
  useEffect(() => {
    if (!open) return;
    const el = input.current;
    el?.focus();
    el?.select();
  }, [open, focusSeq]);

  // A new query or option: search from the screen.
  useEffect(() => {
    if (open) run(false);
  }, [open, query, matchCase, run]);

  // The page changed: search again, keeping the current match. Mutations of
  // the bar itself (its counter) are ignored, or it would rescan forever.
  useEffect(() => {
    if (!open) return;
    let timer: number | undefined;
    const mo = new MutationObserver((records) => {
      if (records.every((r) => bar.current?.contains(r.target))) return;
      if (timer === undefined) {
        timer = window.setTimeout(() => {
          timer = undefined;
          run(true);
        }, RESCAN_MS);
      }
    });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    return () => {
      mo.disconnect();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [open, run]);

  // Closing: drop the highlights and hand focus back.
  useEffect(() => {
    if (open) return;
    clearPaint();
    ranges.current = [];
    cur.current = -1;
    setCount(0);
    setIndex(-1);
    const back = returnFocus.current;
    returnFocus.current = null;
    if (back?.isConnected) back.focus();
  }, [open]);

  if (!open) return null;

  const none = query.trim() !== "" && count === 0;
  const label = query.trim() === "" ? "" : none ? "0/0" : `${index + 1}/${count}${count >= MAX_MATCHES ? "+" : ""}`;

  return (
    <div
      ref={bar}
      data-overlay
      role="search"
      aria-label="Find in page"
      className="fixed right-3 top-1 z-[60] flex h-[30px] items-center gap-1 rounded border-hairline border-bezel-500 bg-chassis-800 pl-2 pr-1 shadow-lg"
    >
      <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" aria-hidden className="shrink-0 text-text-lo">
        <circle cx="7" cy="7" r="4.25" />
        <path d="M10.25 10.25 14 14" />
      </svg>
      <input
        ref={input}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            hide();
          }
        }}
        placeholder="Find in page"
        spellCheck={false}
        aria-label="Find in page"
        title={`Searches the text on screen (${chordHint(CHORD.find)}). Terminal text is not page text.`}
        className={`num h-full w-[220px] min-w-0 bg-transparent text-small placeholder:text-text-lo focus:outline-none ${none ? "text-red-500" : "text-text-hi"}`}
      />
      <span className={`num w-[64px] shrink-0 text-right text-micro tabular-nums ${none ? "text-red-500" : "text-text-lo"}`} aria-live="polite">
        {label}
      </span>
      <span className="mx-1 h-4 w-px shrink-0 bg-bezel-500" aria-hidden />
      <BarButton label="Match case" pressed={matchCase} onClick={toggleCase}>
        <span className="num text-micro">Aa</span>
      </BarButton>
      <BarButton label="Previous match (Shift+Enter, Shift+F3)" disabled={count === 0} onClick={() => step(-1)}>
        <Chevron up />
      </BarButton>
      <BarButton label="Next match (Enter, F3)" disabled={count === 0} onClick={() => step(1)}>
        <Chevron />
      </BarButton>
      <BarButton label="Close (Esc)" onClick={hide}>
        <svg width={12} height={12} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" aria-hidden>
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      </BarButton>
    </div>
  );
}

function BarButton({ label, pressed, disabled, onClick, children }: { label: string; pressed?: boolean; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={`flex h-[22px] w-[24px] shrink-0 items-center justify-center rounded transition-colors duration-hover disabled:cursor-not-allowed disabled:opacity-40
        ${pressed ? "bg-accent-900 text-accent-500" : "text-text-mid hover:bg-chassis-700 hover:text-text-hi"}`}
    >
      {children}
    </button>
  );
}

function Chevron({ up }: { up?: boolean }) {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={up ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"} />
    </svg>
  );
}
