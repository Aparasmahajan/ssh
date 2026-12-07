/**
 * Find in page, the way a browser does it: every visible text match in the
 * app highlighted, one current, Enter / Shift+Enter to walk them.
 *
 * Highlighting uses the CSS Custom Highlight API (`CSS.highlights`): ranges
 * are painted without touching the DOM. Wrapping matches in <mark> would
 * rewrite nodes React owns and corrupt its tree on the next render.
 *
 * What it cannot see, same as a browser: text that is not in the DOM. That is
 * the terminal (a native GPU window or a canvas) and rows a virtualised list
 * has not rendered (the Logs module searches its whole file itself).
 *
 * The matching core (`matchText`) is pure and tested in scripts/test-find.ts;
 * the DOM walk around it is not, and is checked in the app.
 */

/** A text node's position in the joined text: its start, and its block. */
export interface Piece {
  text: string;
  /** Pieces in different blocks are separated, so a match cannot join the
   *  end of one row to the start of the next. */
  block: number;
}

/** A match as (piece, offset) pairs; `end` is exclusive. */
export interface TextMatch {
  start: [number, number];
  end: [number, number];
}

/** Matches past this are not highlighted or counted ("1000+"). */
export const MAX_MATCHES = 1000;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Non-overlapping matches of `query` in the pieces, in document order, at
 * most `cap`. Case folds unless `matchCase`. A run of spaces in the query
 * matches any run of spaces, tabs or no-break spaces, as in a browser.
 * O(total text) plus O(log pieces) per match.
 */
export function matchText(pieces: Piece[], query: string, matchCase: boolean, cap = MAX_MATCHES): TextMatch[] {
  if (!query.trim()) return [];
  const starts: number[] = [];
  let joined = "";
  pieces.forEach((p, i) => {
    if (i > 0 && p.block !== pieces[i - 1]?.block) joined += "\n";
    starts.push(joined.length);
    joined += p.text;
  });
  const pattern = query
    .split(/[ \t\u00a0]+/)
    .map(escapeRegex)
    .join("[ \\t\\u00a0]+");
  // `u` so case folding is Unicode-aware and indices stay in UTF-16 units,
  // which is what DOM offsets are.
  const re = new RegExp(pattern, matchCase ? "gu" : "giu");
  /** The piece holding position `p` of `joined`: last start <= p. */
  const pieceAt = (p: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] ?? 0) <= p) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const out: TextMatch[] = [];
  for (const m of joined.matchAll(re)) {
    if (out.length >= cap) break;
    const s = m.index;
    const e = s + m[0].length;
    if (e === s) continue;
    const a = pieceAt(s);
    // Map the last character, then step past it: an end exactly at a piece
    // boundary belongs to the piece it ends, not the one after.
    const b = pieceAt(e - 1);
    out.push({ start: [a, s - (starts[a] ?? 0)], end: [b, e - (starts[b] ?? 0)] });
  }
  return out;
}

/* ---- DOM ------------------------------------------------------------------- */

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "INPUT", "SELECT", "OPTION", "DATALIST", "CANVAS", "SVG"]);

/** Visible text nodes under `root` and their blocks, skipping `exclude`d
 *  subtrees, hidden elements and form fields. O(nodes). */
export function collectText(root: Element, exclude: (el: Element) => boolean): { nodes: Text[]; pieces: Piece[] } {
  const blockIds = new Map<Element, number>();
  const blockOf = (el: Element): number => {
    // Nearest ancestor that is not laid out inline: a row, a cell, a flex
    // item. Inline pieces of one line share it.
    let b: Element | null = el;
    while (b && b !== root) {
      const d = getComputedStyle(b).display;
      if (!d.startsWith("inline") && d !== "contents") break;
      b = b.parentElement;
    }
    const key = b ?? root;
    let id = blockIds.get(key);
    if (id === undefined) {
      id = blockIds.size;
      blockIds.set(key, id);
    }
    return id;
  };
  const visible = (el: Element): boolean => {
    const cv = (el as Element & { checkVisibility?: (o?: object) => boolean }).checkVisibility;
    if (cv) return cv.call(el, { visibilityProperty: true, checkVisibilityCSS: true });
    const st = getComputedStyle(el);
    return st.display !== "none" && st.visibility !== "hidden";
  };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (n.nodeType === Node.TEXT_NODE) return (n as Text).data.length > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      const el = n as Element;
      if (SKIP_TAGS.has(el.tagName.toUpperCase()) || exclude(el) || !visible(el)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_SKIP;
    },
  });
  const nodes: Text[] = [];
  const pieces: Piece[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    const parent = t.parentElement;
    if (!parent) continue;
    nodes.push(t);
    pieces.push({ text: t.data, block: blockOf(parent) });
  }
  return { nodes, pieces };
}

/** DOM ranges for matches found over `collectText`'s pieces. */
export function toRanges(nodes: Text[], matches: TextMatch[]): Range[] {
  const out: Range[] = [];
  for (const m of matches) {
    const a = nodes[m.start[0]];
    const b = nodes[m.end[0]];
    if (!a || !b) continue;
    const r = document.createRange();
    r.setStart(a, m.start[1]);
    r.setEnd(b, m.end[1]);
    out.push(r);
  }
  return out;
}

/** Is any part of `rect` inside the viewport and every scrolling ancestor of
 *  `el`? A match scrolled out of a panel is not visible even if the panel is. */
export function rectVisible(el: Element, rect: DOMRect): boolean {
  if (rect.width === 0 && rect.height === 0) return false;
  const inside = (o: DOMRect) => rect.bottom > o.top && rect.top < o.bottom && rect.right > o.left && rect.left < o.right;
  if (!inside(new DOMRect(0, 0, window.innerWidth, window.innerHeight))) return false;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const st = getComputedStyle(p);
    if (/(auto|scroll|hidden|clip)/.test(st.overflowY + st.overflowX) && !inside(p.getBoundingClientRect())) return false;
  }
  return true;
}

/** Scroll the range into view if it is not already, centred like a browser. */
export function revealRange(r: Range): void {
  const el = r.startContainer.parentElement;
  if (!el) return;
  if (!rectVisible(el, r.getBoundingClientRect())) el.scrollIntoView({ block: "center", inline: "nearest" });
}

interface HighlightRegistry {
  set(name: string, h: HighlightSet): void;
  delete(name: string): void;
}
/** The setlike part of `Highlight` used here. */
interface HighlightSet {
  add(r: Range): void;
  clear(): void;
}
type HighlightCtor = new (...ranges: Range[]) => HighlightSet;

export const HIGHLIGHT_ALL = "opspilot-find";
export const HIGHLIGHT_CURRENT = "opspilot-find-current";

/**
 * One `Highlight` per name, registered once and changed in place. Replacing
 * the registered object on every keystroke left the previous query's matches
 * painted in WebKitGTK 2.52 (it repaints what a highlight gains, not what it
 * lost to a new object); clearing and refilling the same object repaints
 * both. `null` where the webview has no Highlight API (WebKitGTK < 2.44,
 * Safari < 17.2): find still counts and scrolls there.
 */
let sets: { all: HighlightSet; current: HighlightSet } | null | undefined;
function highlights(): { all: HighlightSet; current: HighlightSet } | null {
  if (sets !== undefined) return sets;
  const reg = (CSS as unknown as { highlights?: HighlightRegistry }).highlights;
  const Highlight = (globalThis as unknown as { Highlight?: HighlightCtor }).Highlight;
  if (!reg || !Highlight) return (sets = null);
  sets = { all: new Highlight(), current: new Highlight() };
  reg.set(HIGHLIGHT_ALL, sets.all);
  reg.set(HIGHLIGHT_CURRENT, sets.current);
  return sets;
}

export function paint(all: Range[], current: Range | null): void {
  const h = highlights();
  if (!h) return;
  h.all.clear();
  for (const r of all) h.all.add(r);
  h.current.clear();
  if (current) h.current.add(current);
}

export function clearPaint(): void {
  const h = highlights();
  if (!h) return;
  h.all.clear();
  h.current.clear();
}

export const highlightSupported = (): boolean => highlights() !== null;
