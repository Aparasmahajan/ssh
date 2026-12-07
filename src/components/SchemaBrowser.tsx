import { useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { fuzzyScore, NO_MATCH } from "@/lib/fuzzy";
import { quoteIdent, type DbSchema, type DbTable, type Engine } from "@/lib/sqlComplete";
import { FilterInput } from "./ModuleKit";

/**
 * The connected database's tables and columns.
 *
 * Click a name to insert it at the caret; double-click a table to preview its
 * first 100 rows. The filter matches table names, and also column names, so
 * "email" finds every table that has one.
 *
 * Flattened to visible rows on expand, collapse and filter, then virtualised
 * (§7: "Flatten the tree ... virtualize rendering. Never recurse during
 * paint."): a schema with thousands of tables costs the rows on screen.
 */

const ROW = 22;

type Node =
  | { kind: "table"; table: DbTable; key: string; open: boolean; label: string }
  | { kind: "column"; table: DbTable; name: string; ty: string; key: string };

export function SchemaBrowser({
  schema,
  engine,
  loading,
  error,
  onRefresh,
  onInsert,
  onPreview,
}: {
  schema: DbSchema | null;
  engine: Engine;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onInsert: (text: string) => void;
  onPreview: (sql: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const nodes = useMemo(() => {
    if (!schema) return [];
    const pattern = filter.trim().toLowerCase();
    const out: Node[] = [];
    const tables = schema.tables
      .map((t) => {
        const label = t.schema === schema.default_schema ? t.name : `${t.schema}.${t.name}`;
        if (!pattern) return { t, label, score: 0, cols: null as string[] | null };
        const s = fuzzyScore(label, label.toLowerCase(), pattern);
        const cols = t.columns.filter((c) => c.name.toLowerCase().includes(pattern)).map((c) => c.name);
        if (s === NO_MATCH && cols.length === 0) return null;
        return { t, label, score: s === NO_MATCH ? -1e6 + cols.length : s, cols: cols.length ? cols : null };
      })
      .filter((x) => x !== null);
    // Default schema first, then by name; by score while filtering.
    tables.sort((a, b) =>
      pattern
        ? b.score - a.score
        : Number(a.t.schema !== schema.default_schema) - Number(b.t.schema !== schema.default_schema) ||
          a.label.localeCompare(b.label),
    );
    for (const { t, label, cols } of tables) {
      const key = `${t.schema}.${t.name}`;
      // While filtering by a column name, its tables open on the matches.
      const isOpen = open.has(key) || cols !== null;
      out.push({ kind: "table", table: t, key, open: isOpen, label });
      if (!isOpen) continue;
      for (const c of t.columns) {
        if (cols && !open.has(key) && !cols.includes(c.name)) continue;
        out.push({ kind: "column", table: t, name: c.name, ty: c.ty, key: `${key}.${c.name}` });
      }
    }
    return out;
  }, [schema, filter, open]);

  const virtualizer = useVirtualizer({
    count: nodes.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW,
    overscan: 12,
  });

  const toggle = (key: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const tableRef = (t: DbTable) =>
    schema && t.schema !== schema.default_schema
      ? `${quoteIdent(t.schema, engine)}.${quoteIdent(t.name, engine)}`
      : quoteIdent(t.name, engine);

  const count = schema?.tables.length ?? 0;

  return (
    <aside className="flex w-[220px] shrink-0 flex-col border-r-hairline border-bezel-500 bg-chassis-800" aria-label="Schema">
      <div className="flex h-[30px] shrink-0 items-center gap-2 border-b-hairline border-bezel-500 px-2">
        <span className="font-condensed uppercase text-eyebrow text-text-hi">Schema</span>
        <span className="num text-micro text-text-lo">{loading ? "loading…" : count ? count.toLocaleString() : ""}</span>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          title="Reload tables and columns"
          aria-label="Reload schema"
          className="ml-auto text-small text-text-lo hover:text-accent-500 disabled:opacity-40"
        >
          ↻
        </button>
      </div>
      <div className="shrink-0 border-b-hairline border-bezel-500 p-2">
        <FilterInput value={filter} onChange={setFilter} placeholder="filter tables, columns" />
      </div>
      {error && <p className="shrink-0 px-2 py-1 text-micro text-red-500">{error}</p>}
      {schema?.truncated && (
        <p className="shrink-0 px-2 py-1 text-micro text-warn-500">Very large schema: only the first 50,000 columns are listed.</p>
      )}
      {schema && count === 0 && !loading && <p className="px-2 py-2 text-micro text-text-lo">No tables.</p>}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto">
        <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
          {virtualizer.getVirtualItems().map((v) => {
            const n = nodes[v.index];
            if (!n) return null;
            const style = { position: "absolute" as const, top: 0, left: 0, right: 0, height: ROW, transform: `translateY(${v.start}px)` };
            if (n.kind === "table") {
              return (
                <div
                  key={n.key}
                  style={style}
                  role="button"
                  tabIndex={-1}
                  title={`${n.table.view ? "view" : "table"} ${n.table.schema}.${n.table.name} · click to insert, double-click to preview`}
                  onClick={() => onInsert(tableRef(n.table))}
                  onDoubleClick={() => onPreview(`select * from ${tableRef(n.table)} limit 100;`)}
                  className="row-hoverable flex cursor-pointer items-center gap-1 px-1 text-small text-text-mid hover:text-text-hi"
                >
                  <button
                    type="button"
                    aria-label={n.open ? "Collapse" : "Expand"}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggle(n.key);
                    }}
                    onDoubleClick={(e) => e.stopPropagation()}
                    className="w-4 shrink-0 text-micro text-text-lo hover:text-text-hi"
                  >
                    {n.open ? "▾" : "▸"}
                  </button>
                  <span className={`w-3 shrink-0 text-center text-micro ${n.table.view ? "text-cyan-400" : "text-accent-500"}`}>
                    {n.table.view ? "V" : "T"}
                  </span>
                  <span className="num min-w-0 flex-1 truncate">{n.label}</span>
                </div>
              );
            }
            return (
              <div
                key={n.key}
                style={style}
                role="button"
                tabIndex={-1}
                title={`${n.name} ${n.ty} · click to insert`}
                onClick={() => onInsert(quoteIdent(n.name, engine))}
                className="row-hoverable flex cursor-pointer items-center gap-2 pl-9 pr-2 text-small text-text-mid hover:text-text-hi"
              >
                <span className="num min-w-0 flex-1 truncate">{n.name}</span>
                <span className="num shrink-0 truncate text-micro text-text-lo">{n.ty}</span>
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}
