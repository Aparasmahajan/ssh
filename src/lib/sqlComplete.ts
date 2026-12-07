/**
 * SQL autocomplete over the connected database's schema (`db_schema`).
 *
 * Context, not a parser: it reads the identifier at the caret and what comes
 * just before it, which is what decides what is useful there.
 *
 *   after FROM / JOIN / INTO / UPDATE / TABLE   → tables (and schemas)
 *   after `x.`                                  → columns of table or alias x,
 *                                                 or tables of schema x
 *   anywhere else                               → columns of the tables the
 *                                                 query names, then tables,
 *                                                 then keywords
 *
 * Ranking is the host list's fuzzy scorer (§7, §11: "autocomplete via FST +
 * fuzzy, same code path as the host tree"), with a bonus for a prefix match.
 * Nothing is suggested inside a string literal or a comment.
 *
 * No imports but the scorer, so `scripts/test-sql-complete.ts` runs it under
 * bare node.
 */
import { fuzzyScore, NO_MATCH } from "./fuzzy";

export interface DbColumn {
  name: string;
  ty: string;
}

export interface DbTable {
  schema: string;
  name: string;
  view: boolean;
  columns: DbColumn[];
}

export interface DbSchema {
  default_schema: string;
  tables: DbTable[];
  truncated: boolean;
}

export type Engine = "postgres" | "mysql" | "sqlite";

export interface Suggestion {
  label: string;
  /** What replaces the typed word. */
  insert: string;
  kind: "table" | "view" | "column" | "schema" | "keyword";
  /** A column's type, a table's schema. */
  detail: string;
}

export interface Completion {
  /** The typed word is `sql.slice(from, to)`; accepting replaces it. */
  from: number;
  to: number;
  items: Suggestion[];
}

const MAX_ITEMS = 50;

const KEYWORDS = [
  "select", "from", "where", "join", "left join", "inner join", "on", "and", "or", "not", "null",
  "is", "in", "as", "like", "between", "exists", "distinct", "group by", "order by", "having",
  "limit", "offset", "union", "case", "when", "then", "else", "end", "asc", "desc", "with",
  "insert into", "values", "update", "set", "delete from", "returning", "count", "create table",
  "alter table", "drop table", "begin", "commit", "rollback",
];

/** Reserved in at least one engine: a column with one of these names must be quoted. */
const RESERVED = new Set([
  "all", "and", "any", "as", "asc", "between", "by", "case", "check", "column", "constraint", "create",
  "cross", "default", "delete", "desc", "distinct", "drop", "else", "end", "exists", "for", "foreign",
  "from", "full", "grant", "group", "having", "in", "index", "inner", "insert", "into", "is", "join",
  "key", "left", "like", "limit", "not", "null", "offset", "on", "or", "order", "outer", "primary",
  "references", "right", "select", "set", "table", "then", "to", "union", "unique", "update", "user",
  "using", "values", "when", "where", "with",
]);

/** Words that end a FROM item, so `from users where` does not read `where` as an alias. */
const NOT_ALIAS = new Set([
  "where", "join", "left", "right", "inner", "outer", "full", "cross", "on", "using", "group",
  "order", "limit", "offset", "having", "union", "set", "values", "natural", "window", "returning",
]);

const IDENT = /[A-Za-z0-9_$]/;

/** Is `pos` inside a string literal or a comment? One forward pass, O(pos). */
export function inLiteral(sql: string, pos: number): boolean {
  let i = 0;
  while (i < pos) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === "`") {
      const end = sql.indexOf(c, i + 1);
      if (end === -1 || end >= pos) return c === "'";
      i = end + 1;
    } else if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      if (end === -1 || end >= pos) return true;
      i = end + 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1 || end + 2 > pos) return true;
      i = end + 2;
    } else {
      i++;
    }
  }
  return false;
}

/** Table references in the query: alias (or bare name) → table, lowercased keys. */
export function tableRefs(sql: string, schema: DbSchema): Map<string, DbTable> {
  const refs = new Map<string, DbTable>();
  const re = /\b(?:from|join|update|into)\s+([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?)(?:\s+(?:as\s+)?([A-Za-z_][\w$]*))?/gi;
  for (const m of sql.matchAll(re)) {
    const t = findTable(m[1] ?? "", schema);
    if (!t) continue;
    refs.set(t.name.toLowerCase(), t);
    const alias = m[2]?.toLowerCase();
    if (alias && !NOT_ALIAS.has(alias)) refs.set(alias, t);
  }
  return refs;
}

function findTable(ref: string, schema: DbSchema): DbTable | undefined {
  const [a, b] = ref.toLowerCase().split(".");
  if (b !== undefined) return schema.tables.find((t) => t.schema.toLowerCase() === a && t.name.toLowerCase() === b);
  const d = schema.default_schema.toLowerCase();
  return (
    schema.tables.find((t) => t.schema.toLowerCase() === d && t.name.toLowerCase() === a) ??
    schema.tables.find((t) => t.name.toLowerCase() === a)
  );
}

/** Quote an identifier only where the engine needs it. */
export function quoteIdent(name: string, engine: Engine): string {
  // Postgres folds unquoted names to lower case, so `Users` needs quotes.
  const plain = /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) && !(engine === "postgres" && /[A-Z]/.test(name));
  if (plain && !RESERVED.has(name.toLowerCase())) return name;
  return engine === "mysql" ? `\`${name.replace(/`/g, "``")}\`` : `"${name.replace(/"/g, '""')}"`;
}

function tableInsert(t: DbTable, schema: DbSchema, engine: Engine, qualified: boolean): string {
  const name = quoteIdent(t.name, engine);
  return !qualified && t.schema !== schema.default_schema ? `${quoteIdent(t.schema, engine)}.${name}` : name;
}

/**
 * What to suggest at `caret`. `force` (Ctrl+Space) lists even with nothing
 * typed. Returns null when there is nothing worth showing.
 */
export function complete(sql: string, caret: number, schema: DbSchema, engine: Engine, force = false): Completion | null {
  if (inLiteral(sql, caret)) return null;
  let start = caret;
  while (start > 0 && (IDENT.test(sql[start - 1] ?? "") || sql[start - 1] === ".")) start--;
  let to = caret;
  while (to < sql.length && IDENT.test(sql[to] ?? "")) to++;
  const token = sql.slice(start, caret);
  if (!token && !force) return null;
  if (/^[0-9]/.test(token)) return null;

  const dot = token.lastIndexOf(".");
  const word = dot === -1 ? token : token.slice(dot + 1);
  const from = dot === -1 ? start : start + dot + 1;
  let candidates: { s: Suggestion; bonus: number }[] = [];

  if (dot !== -1) {
    const q = token.slice(0, dot).toLowerCase();
    const inSchema = schema.tables.filter((t) => t.schema.toLowerCase() === q);
    const table = tableRefs(sql, schema).get(q) ?? (inSchema.length ? undefined : findTable(q, schema));
    if (table) {
      candidates = table.columns.map((c, i) => ({
        s: { label: c.name, insert: quoteIdent(c.name, engine), kind: "column", detail: c.ty },
        bonus: -i, // ordinal order when nothing is typed
      }));
    } else {
      candidates = inSchema.map((t) => ({
        s: { label: t.name, insert: tableInsert(t, schema, engine, true), kind: t.view ? "view" : "table", detail: t.schema },
        bonus: 0,
      }));
    }
    if (!word && !force && candidates.length === 0) return null;
  } else {
    const before = sql.slice(0, start).replace(/\s+$/, "");
    const wantsTable = /\b(from|join|into|update|table)$/i.test(before);
    const upper = token.length > 0 && token === token.toUpperCase() && /[A-Z]/.test(token);
    for (const t of schema.tables) {
      const qual = t.schema !== schema.default_schema;
      candidates.push({
        s: {
          label: qual ? `${t.schema}.${t.name}` : t.name,
          insert: tableInsert(t, schema, engine, false),
          kind: t.view ? "view" : "table",
          // The schema only where it says something.
          detail: qual ? t.schema : t.view ? "view" : "table",
        },
        bonus: wantsTable ? 40 : 0,
      });
    }
    if (wantsTable) {
      for (const s of new Set(schema.tables.map((t) => t.schema))) {
        if (s !== schema.default_schema) candidates.push({ s: { label: s, insert: quoteIdent(s, engine), kind: "schema", detail: "schema" }, bonus: 0 });
      }
    } else {
      const refs = [...new Set(tableRefs(sql, schema).values())];
      const seen = new Set<string>();
      // Columns of the tables this query names; with none named yet, every
      // column, once each.
      for (const t of refs.length ? refs : schema.tables) {
        for (const c of t.columns) {
          if (seen.has(c.name)) continue;
          seen.add(c.name);
          candidates.push({
            s: { label: c.name, insert: quoteIdent(c.name, engine), kind: "column", detail: refs.length ? `${t.name} · ${c.ty}` : c.ty },
            bonus: refs.length ? 60 : 10,
          });
        }
      }
      for (const k of KEYWORDS) {
        candidates.push({ s: { label: k, insert: upper ? k.toUpperCase() : k, kind: "keyword", detail: "" }, bonus: -5 });
      }
    }
  }

  const pattern = word.toLowerCase();
  const scored: { s: Suggestion; score: number }[] = [];
  for (const { s, bonus } of candidates) {
    if (!pattern) {
      scored.push({ s, score: bonus });
      continue;
    }
    const lower = s.label.toLowerCase();
    const f = fuzzyScore(s.label, lower, pattern);
    if (f === NO_MATCH) continue;
    const prefix = lower.startsWith(pattern) || lower.split(".").pop()?.startsWith(pattern) ? 100 : 0;
    scored.push({ s, score: f + prefix + bonus });
  }
  scored.sort((a, b) => b.score - a.score || a.s.label.length - b.s.label.length);
  const items = scored.slice(0, MAX_ITEMS).map((x) => x.s);

  // The word is already complete and nothing else matches: no popup.
  if (!force && items.length === 1 && items[0]?.insert.toLowerCase() === word.toLowerCase()) return null;
  if (items.length === 0) return null;
  return { from, to, items };
}
