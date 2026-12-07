/**
 * The API module's pure text work: request shapes, cURL in and out, and the
 * line diff behind the response viewer's diff mode.
 *
 * No imports, so `scripts/test-http.ts` runs it under bare node.
 */

/* ---- Shapes (mirror crates/core-store/src/api.rs) ------------------------- */

export interface Pair {
  name: string;
  value: string;
  /** Absent in TOML means true. */
  enabled?: boolean;
}

export type BodyKind = "none" | "json" | "text" | "form";
export type AuthKind = "none" | "basic" | "bearer";

export interface Auth {
  kind: AuthKind;
  user?: string;
  password?: string;
  token?: string;
}

export interface ApiRequest {
  id: string;
  name: string;
  folder?: string;
  method: string;
  url: string;
  params?: Pair[];
  headers?: Pair[];
  body_kind?: BodyKind;
  body?: string;
  form?: Pair[];
  auth?: Auth | null;
  tls?: "" | "verify" | "no-verify";
  no_redirects?: boolean;
  timeout_ms?: number;
  /** A connected SSH host key (`user@host:port`): send from there. */
  via?: string;
}

export interface Collection {
  id: string;
  name: string;
  variables?: Record<string, string>;
  environments?: Record<string, Record<string, string>>;
  requests: ApiRequest[];
}

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

export const on = (p: Pair) => p.enabled !== false;

/** The collection's variables with environment `env` on top. */
export function effectiveVars(c: Collection | null, env: string | null): Record<string, string> {
  if (!c) return {};
  return { ...(c.variables ?? {}), ...((env && c.environments?.[env]) || {}) };
}

/** `{{name}}` references in `s`, in order, without duplicates. */
export function varRefs(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)) {
    const name = m[1] ?? "";
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/** Every `{{name}}` a request uses that `vars` does not define. */
export function missingVars(r: ApiRequest, vars: Record<string, string>): string[] {
  const fields = [
    r.url,
    r.body ?? "",
    r.auth?.user ?? "",
    r.auth?.password ?? "",
    r.auth?.token ?? "",
    ...[...(r.params ?? []), ...(r.headers ?? []), ...(r.form ?? [])].filter(on).flatMap((p) => [p.name, p.value]),
  ];
  const missing: string[] = [];
  for (const f of fields) for (const v of varRefs(f)) if (!(v in vars) && !missing.includes(v)) missing.push(v);
  return missing;
}

/** A boring id from a display name, unique among `taken`. */
export function slug(name: string, taken: Iterable<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "request";
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`;
}

/* ---- cURL ------------------------------------------------------------------ */

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The request as a cURL command, `{{variables}}` left as written (they may
 * be vault references, which must not be expanded into a clipboard).
 */
export function toCurl(r: ApiRequest): string {
  let url = r.url.trim();
  const params = (r.params ?? []).filter((p) => on(p) && p.name.trim());
  if (params.length) {
    const q = params.map((p) => `${encodeURIComponent(p.name)}=${encodeURIComponent(p.value)}`).join("&");
    url += (url.includes("?") ? "&" : "?") + q;
  }
  const parts = ["curl"];
  const method = r.method.toUpperCase();
  const kind = r.body_kind ?? "none";
  const hasBody = kind !== "none";
  if (method === "HEAD") parts.push("--head");
  else if (method !== "GET" || hasBody) parts.push("-X", method);
  parts.push(sq(url));
  for (const h of (r.headers ?? []).filter((h) => on(h) && h.name.trim())) parts.push("-H", sq(`${h.name}: ${h.value}`));
  const has = (n: string) => (r.headers ?? []).some((h) => on(h) && h.name.trim().toLowerCase() === n);
  if (r.auth?.kind === "basic" && !has("authorization")) parts.push("-u", sq(`${r.auth.user ?? ""}:${r.auth.password ?? ""}`));
  if (r.auth?.kind === "bearer" && !has("authorization")) parts.push("-H", sq(`Authorization: Bearer ${r.auth.token ?? ""}`));
  if (kind === "json" || kind === "text") {
    if (!has("content-type")) parts.push("-H", sq(kind === "json" ? "Content-Type: application/json" : "Content-Type: text/plain; charset=utf-8"));
    parts.push("--data-raw", sq(r.body ?? ""));
  } else if (kind === "form") {
    for (const f of (r.form ?? []).filter((f) => on(f) && f.name.trim())) parts.push("--data-urlencode", sq(`${f.name}=${f.value}`));
  }
  if (r.tls === "no-verify") parts.push("-k");
  if (!r.no_redirects) parts.push("-L");
  return parts.join(" ");
}

/** Split a shell command line the way sh would (quotes, backslashes, line
 *  continuations), without expanding anything. */
export function shellWords(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let started = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\" && (s[i + 1] === "\n" || (s[i + 1] === "\r" && s[i + 2] === "\n"))) {
      i += s[i + 1] === "\r" ? 3 : 2;
      continue;
    }
    if (/\s/.test(c)) {
      if (started) out.push(cur);
      cur = "";
      started = false;
      i++;
      continue;
    }
    started = true;
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new Error("unclosed ' quote");
      cur += s.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\" && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1]!)) {
          if (s[i + 1] !== "\n") cur += s[i + 1];
          i += 2;
        } else cur += s[i++];
      }
      if (i >= s.length) throw new Error('unclosed " quote');
      i++;
    } else if (c === "$" && s[i + 1] === "'") {
      // Bash ANSI-C quoting, as Chrome's "Copy as cURL (bash)" emits.
      i += 2;
      while (i < s.length && s[i] !== "'") {
        if (s[i] === "\\" && i + 1 < s.length) {
          const e = s[i + 1]!;
          cur += ({ n: "\n", t: "\t", r: "\r", "'": "'", '"': '"', "\\": "\\" } as Record<string, string>)[e] ?? `\\${e}`;
          i += 2;
        } else cur += s[i++];
      }
      i++;
    } else if (c === "\\" && i + 1 < s.length) {
      cur += s[i + 1];
      i += 2;
    } else {
      cur += c;
      i++;
    }
  }
  if (started) out.push(cur);
  return out;
}

/** True if `s` looks like a pasted cURL command rather than a URL. */
export const isCurl = (s: string) => /^\s*curl\s/i.test(s);

/**
 * A request from a cURL command (as browsers' "Copy as cURL" produce). Flags
 * that do not map to a request field are ignored; a flag that needs a file
 * (`-d @body.json`) is an error, since the file is not here.
 */
export function fromCurl(cmd: string): Omit<ApiRequest, "id" | "name"> {
  const w = shellWords(cmd.trim());
  if (w[0]?.toLowerCase() !== "curl") throw new Error("not a curl command");
  let method = "";
  let url = "";
  const headers: Pair[] = [];
  const data: string[] = [];
  const urlencoded: string[] = [];
  let user: string | null = null;
  let insecure = false;
  let getData = false;
  let head = false;
  const valueFlags = new Set([
    "-X", "--request", "-H", "--header", "-d", "--data", "--data-raw", "--data-binary", "--data-ascii",
    "--data-urlencode", "-u", "--user", "--url", "-A", "--user-agent", "-b", "--cookie", "-e", "--referer",
    "-o", "--output", "-m", "--max-time", "--connect-timeout", "-x", "--proxy", "-w", "--write-out",
  ]);
  for (let i = 1; i < w.length; i++) {
    let a = w[i]!;
    let v: string | undefined;
    // --flag=value and -Xvalue forms.
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    if (eq > 0 && valueFlags.has(a.slice(0, eq))) {
      v = a.slice(eq + 1);
      a = a.slice(0, eq);
    } else if (/^-[XHdubAe]./.test(a) && !a.startsWith("--")) {
      v = a.slice(2);
      a = a.slice(0, 2);
    }
    const next = () => {
      if (v !== undefined) return v;
      const n = w[++i];
      if (n === undefined) throw new Error(`${a} needs a value`);
      return n;
    };
    switch (a) {
      case "-X": case "--request": method = next().toUpperCase(); break;
      case "-H": case "--header": {
        const h = next();
        const c = h.indexOf(":");
        if (c > 0) headers.push({ name: h.slice(0, c).trim(), value: h.slice(c + 1).trim() });
        break;
      }
      case "-d": case "--data": case "--data-raw": case "--data-binary": case "--data-ascii": {
        const d = next();
        if (d.startsWith("@") && a !== "--data-raw") throw new Error(`${a} ${d}: reading a file is not supported; paste its contents`);
        data.push(d);
        break;
      }
      case "--data-urlencode": urlencoded.push(next()); break;
      case "-u": case "--user": user = next(); break;
      case "--url": url = next(); break;
      case "-A": case "--user-agent": headers.push({ name: "User-Agent", value: next() }); break;
      case "-b": case "--cookie": headers.push({ name: "Cookie", value: next() }); break;
      case "-e": case "--referer": headers.push({ name: "Referer", value: next() }); break;
      case "-k": case "--insecure": insecure = true; break;
      case "-G": case "--get": getData = true; break;
      case "-I": case "--head": head = true; break;
      default:
        if (valueFlags.has(a)) next();
        else if (!a.startsWith("-") && !url) url = a;
    }
  }
  if (!url) throw new Error("no URL in the curl command");
  const r: Omit<ApiRequest, "id" | "name"> = { method: "GET", url, headers, params: [], body_kind: "none" };
  if (insecure) r.tls = "no-verify";
  if (user !== null) {
    const c = user.indexOf(":");
    r.auth = { kind: "basic", user: c < 0 ? user : user.slice(0, c), password: c < 0 ? "" : user.slice(c + 1) };
  }
  const ct = headers.find((h) => h.name.toLowerCase() === "content-type")?.value.toLowerCase() ?? "";
  const pairs = (s: string) =>
    s.split("&").filter(Boolean).map((kv) => {
      const e = kv.indexOf("=");
      const dec = (x: string) => {
        try { return decodeURIComponent(x.replace(/\+/g, " ")); } catch { return x; }
      };
      return e < 0 ? { name: dec(kv), value: "" } : { name: dec(kv.slice(0, e)), value: dec(kv.slice(e + 1)) };
    });
  const encodedPairs = urlencoded.map((u) => {
    const e = u.indexOf("=");
    return e < 0 ? { name: u, value: "" } : { name: u.slice(0, e), value: u.slice(e + 1) };
  });
  if (getData) {
    r.params = [...data.flatMap(pairs), ...encodedPairs];
  } else if (data.length || urlencoded.length) {
    const body = data.join("&");
    const trimmed = body.trimStart();
    if (ct.includes("json") || (!urlencoded.length && (trimmed.startsWith("{") || trimmed.startsWith("[")))) {
      r.body_kind = "json";
      r.body = body;
    } else if (!ct || ct.includes("x-www-form-urlencoded")) {
      r.body_kind = "form";
      r.form = [...data.flatMap(pairs), ...encodedPairs];
    } else {
      r.body_kind = "text";
      r.body = body;
    }
    // The body kind sets this header itself; keep a non-default one.
    const ctDefault = { json: "application/json", form: "application/x-www-form-urlencoded", text: "" }[r.body_kind];
    if (ctDefault && ct.startsWith(ctDefault)) r.headers = headers.filter((h) => h.name.toLowerCase() !== "content-type");
  }
  r.method = method || (head ? "HEAD" : !getData && (data.length || urlencoded.length) ? "POST" : "GET");
  // Query parameters as rows, so they can be edited one by one.
  const q = r.url.indexOf("?");
  if (q >= 0 && !r.url.includes("{{")) {
    const hash = r.url.indexOf("#", q);
    const query = r.url.slice(q + 1, hash < 0 ? undefined : hash);
    r.params = [...pairs(query), ...(r.params ?? [])];
    r.url = r.url.slice(0, q);
  }
  return r;
}

/* ---- Line diff --------------------------------------------------------------- */

export type DiffOp = { kind: "eq" | "del" | "add"; a: number; b: number; text: string };

export interface Diff {
  ops: DiffOp[];
  added: number;
  removed: number;
  /** The inputs were too different for the edit budget: no ops. */
  tooLarge: boolean;
}

/**
 * Myers' O((N+M)·D) diff over lines, after trimming the common prefix and
 * suffix. `maxEdits` bounds D, and so time and memory (one Int32Array of
 * 2d+1 per step: O(D²) total): two unrelated 100,000-line bodies give up
 * quickly instead of freezing the page.
 */
export function diffLines(aText: string, bText: string, maxEdits = 4000): Diff {
  const a = aText.split("\n");
  const b = bText.split("\n");
  // Lines to small ints, so the inner loop compares numbers.
  const ids = new Map<string, number>();
  const id = (s: string) => {
    let v = ids.get(s);
    if (v === undefined) ids.set(s, (v = ids.size));
    return v;
  };
  const A = Int32Array.from(a, id);
  const B = Int32Array.from(b, id);
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const n = A.length - pre - suf;
  const m = B.length - pre - suf;
  const ops: DiffOp[] = [];
  for (let i = 0; i < pre; i++) ops.push({ kind: "eq", a: i, b: i, text: a[i]! });

  const max = n + m;
  const trace: Int32Array[] = [];
  let v = new Int32Array(1);
  let found = -1;
  // V indexed by k + d for the step's own width; x at k, from step d-1.
  outer: for (let d = 0; d <= Math.min(max, maxEdits); d++) {
    const next = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      const get = (kk: number) => v[kk + (d - 1)] ?? 0;
      let x: number;
      if (d === 0) x = 0;
      else if (k === -d || (k !== d && get(k - 1) < get(k + 1))) x = get(k + 1);
      else x = get(k - 1) + 1;
      let y = x - k;
      while (x < n && y < m && A[pre + x] === B[pre + y]) {
        x++;
        y++;
      }
      next[k + d] = x;
      if (x >= n && y >= m) {
        trace.push(next);
        found = d;
        break outer;
      }
    }
    trace.push(next);
    v = next;
  }
  if (found < 0) return { ops: [], added: 0, removed: 0, tooLarge: true };

  // Walk back from (n, m) through the snapshots.
  const mid: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1]!;
    const get = (kk: number) => prev[kk + (d - 1)] ?? 0;
    const k = x - y;
    const down = k === -d || (k !== d && get(k - 1) < get(k + 1));
    const pk = down ? k + 1 : k - 1;
    const px = get(pk);
    const py = px - pk;
    while (x > px + (down ? 0 : 1) && y > py + (down ? 1 : 0)) {
      x--;
      y--;
      mid.push({ kind: "eq", a: pre + x, b: pre + y, text: a[pre + x]! });
    }
    if (down) {
      y--;
      mid.push({ kind: "add", a: pre + x, b: pre + y, text: b[pre + y]! });
    } else {
      x--;
      mid.push({ kind: "del", a: pre + x, b: pre + y, text: a[pre + x]! });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    mid.push({ kind: "eq", a: pre + x, b: pre + y, text: a[pre + x]! });
  }
  mid.reverse();
  ops.push(...mid);
  for (let i = 0; i < suf; i++) {
    const ai = A.length - suf + i;
    const bi = B.length - suf + i;
    ops.push({ kind: "eq", a: ai, b: bi, text: a[ai]! });
  }
  let added = 0;
  let removed = 0;
  for (const o of ops) {
    if (o.kind === "add") added++;
    else if (o.kind === "del") removed++;
  }
  return { ops, added, removed, tooLarge: false };
}

export type DiffRow = DiffOp | { kind: "gap"; hidden: number };

/** Unified-diff rows: changes with `context` unchanged lines around each,
 *  longer unchanged runs folded into one "gap" row. */
export function foldDiff(ops: DiffOp[], context = 3): DiffRow[] {
  const keep = new Uint8Array(ops.length);
  ops.forEach((o, i) => {
    if (o.kind === "eq") return;
    for (let j = Math.max(0, i - context); j <= Math.min(ops.length - 1, i + context); j++) keep[j] = 1;
  });
  const rows: DiffRow[] = [];
  let hidden = 0;
  ops.forEach((o, i) => {
    if (keep[i]) {
      if (hidden) rows.push({ kind: "gap", hidden });
      hidden = 0;
      rows.push(o);
    } else hidden++;
  });
  if (hidden) rows.push({ kind: "gap", hidden });
  return rows;
}

/* ---- Display helpers ----------------------------------------------------------- */

export type JsonTok = { t: "key" | "str" | "num" | "lit" | "punct" | "ws"; s: string };

/** Colour one line of pretty-printed JSON. Lines only, never the whole body:
 *  only the rows on screen are tokenised. */
export function jsonLine(line: string): JsonTok[] {
  const out: JsonTok[] = [];
  let i = 0;
  while (i < line.length) {
    const c = line[i]!;
    if (c === " ") {
      let j = i;
      while (line[j] === " ") j++;
      out.push({ t: "ws", s: line.slice(i, j) });
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      while (j < line.length && line[j] !== '"') j += line[j] === "\\" ? 2 : 1;
      j = Math.min(j + 1, line.length);
      const s = line.slice(i, j);
      const isKey = line.slice(j).startsWith(":");
      out.push({ t: isKey ? "key" : "str", s });
      i = j;
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      let j = i + 1;
      while (j < line.length && /[0-9eE+\-.]/.test(line[j]!)) j++;
      out.push({ t: "num", s: line.slice(i, j) });
      i = j;
    } else if (/[a-z]/.test(c)) {
      let j = i;
      while (j < line.length && /[a-z]/.test(line[j]!)) j++;
      out.push({ t: "lit", s: line.slice(i, j) });
      i = j;
    } else {
      out.push({ t: "punct", s: c });
      i++;
    }
  }
  return out;
}

export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function humanMs(ms: number): string {
  if (ms < 1) return `${ms.toFixed(2)} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}
