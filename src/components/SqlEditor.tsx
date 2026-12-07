import { useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import { complete, type Completion, type DbSchema, type Engine } from "@/lib/sqlComplete";

/**
 * The SQL editor: a textarea with autocomplete from the connected schema
 * (lib/sqlComplete.ts).
 *
 * Typing a name opens suggestions at the caret; Ctrl+Space opens them with
 * nothing typed. ↑/↓ choose, Enter or Tab accept, Esc closes. Ctrl+Enter runs
 * the query, as before, whether or not the list is open.
 */
export function SqlEditor({
  value,
  onChange,
  onRun,
  schema,
  engine,
  editorRef,
}: {
  value: string;
  onChange: (v: string) => void;
  onRun: () => void;
  schema: DbSchema | null;
  engine: Engine;
  editorRef: MutableRefObject<HTMLTextAreaElement | null>;
}) {
  const [comp, setComp] = useState<Completion | null>(null);
  const [sel, setSel] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  /** Where the caret goes after a programmatic edit lands in the DOM. */
  const pendingCaret = useRef<number | null>(null);

  useLayoutEffect(() => {
    const el = editorRef.current;
    if (el && pendingCaret.current !== null) {
      el.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [value, editorRef]);

  const suggest = (text: string, caret: number, force: boolean) => {
    const el = editorRef.current;
    const c = schema && el ? complete(text, caret, schema, engine, force) : null;
    setComp(c);
    setSel(0);
    setPos(c && el ? caretPoint(el, text, c.from) : null);
  };

  const accept = (i: number) => {
    const item = comp?.items[i];
    if (!comp || !item) return;
    const next = value.slice(0, comp.from) + item.insert + value.slice(comp.to);
    pendingCaret.current = comp.from + item.insert.length;
    setComp(null);
    onChange(next);
  };

  return (
    <div className="relative h-[150px] shrink-0 resize-y overflow-hidden border-b-hairline border-bezel-500">
      <textarea
        ref={editorRef}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          // Only typing opens the list; deleting narrows one already open.
          const typed = (e.nativeEvent as InputEvent).inputType?.startsWith("insert");
          if (typed || comp) suggest(e.target.value, e.target.selectionStart, false);
        }}
        onKeyDown={(e) => {
          // Ctrl+Enter on every platform: ⌘⏎ is the zoom chord on macOS.
          if (e.key === "Enter" && e.ctrlKey && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            setComp(null);
            onRun();
            return;
          }
          if (e.key === " " && e.ctrlKey) {
            e.preventDefault();
            suggest(value, e.currentTarget.selectionStart, true);
            return;
          }
          if (!comp) return;
          const n = comp.items.length;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setSel((s) => (s + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
          } else if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
            e.preventDefault();
            accept(sel);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setComp(null);
          } else if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
            setComp(null);
          }
        }}
        onBlur={() => setComp(null)}
        onScroll={() => setComp(null)}
        onMouseDown={() => setComp(null)}
        spellCheck={false}
        aria-label="SQL"
        aria-autocomplete="list"
        aria-expanded={comp !== null}
        className="h-full w-full resize-none bg-chassis-900 p-3 font-[family-name:var(--font-term)] text-small text-text-hi outline-none"
      />
      {comp && pos && (
        <ul
          role="listbox"
          aria-label="Suggestions"
          // Fixed, so the editor's own clipping does not cut the list off.
          style={{ left: pos.left, top: pos.top }}
          className="fixed z-40 max-h-[220px] w-[320px] overflow-auto rounded border-hairline border-bezel-500 bg-chassis-800 py-1 shadow-lg"
        >
          {comp.items.map((it, i) => (
            <li
              key={`${it.kind}:${it.label}`}
              role="option"
              aria-selected={i === sel}
              // mousedown, not click: a click would blur the textarea first.
              onMouseDown={(e) => {
                e.preventDefault();
                accept(i);
              }}
              ref={i === sel ? (li) => li?.scrollIntoView({ block: "nearest" }) : undefined}
              className={`flex cursor-pointer items-center gap-2 px-2 py-[2px] text-small ${
                i === sel ? "bg-chassis-700 text-text-hi" : "text-text-mid"
              }`}
            >
              <span className={`w-3 shrink-0 text-center text-micro ${KIND_TONE[it.kind]}`}>{KIND_GLYPH[it.kind]}</span>
              <span className="num min-w-0 flex-1 truncate">{it.label}</span>
              {it.detail && <span className="num shrink-0 truncate text-micro text-text-lo">{it.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const KIND_GLYPH = { table: "T", view: "V", column: "c", schema: "S", keyword: "k" } as const;
const KIND_TONE = {
  table: "text-accent-500",
  view: "text-cyan-400",
  column: "text-text-mid",
  schema: "text-warn-500",
  keyword: "text-text-lo",
} as const;

/**
 * Viewport position just below the character at `index`, by mirroring the
 * textarea's text into a hidden div with the same box and font. The browser
 * gives no caret coordinates for a textarea, and this is the standard way.
 */
function caretPoint(el: HTMLTextAreaElement, text: string, index: number): { left: number; top: number } {
  const style = getComputedStyle(el);
  const mirror = document.createElement("div");
  for (const p of [
    "boxSizing", "width", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth",
    "borderLeftWidth", "fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "tabSize",
  ] as const) {
    mirror.style[p] = style[p];
  }
  mirror.style.position = "absolute";
  mirror.style.visibility = "hidden";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.overflowWrap = "break-word";
  mirror.textContent = text.slice(0, index);
  const mark = document.createElement("span");
  mark.textContent = "​";
  mirror.appendChild(mark);
  document.body.appendChild(mirror);
  const box = el.getBoundingClientRect();
  const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4;
  const left = box.left + mark.offsetLeft - el.scrollLeft;
  const top = box.top + mark.offsetTop - el.scrollTop + line;
  mirror.remove();
  // Keep the list on screen.
  return {
    left: Math.max(4, Math.min(left, window.innerWidth - 328)),
    top: Math.min(top, window.innerHeight - 228),
  };
}
