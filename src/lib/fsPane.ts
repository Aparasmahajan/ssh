/**
 * Paths, ordering and permission bits for the SFTP panes.
 *
 * No imports, so `scripts/test-fs-pane.ts` runs it under bare node. Remote
 * paths are always POSIX; local ones use whatever separator the path already
 * has, so a Windows path stays a Windows path.
 */

export type Side = "local" | "remote";

export interface PaneEntry {
  name: string;
  kind: "file" | "dir" | "symlink" | "other";
  size: number;
  modified: number | null;
  permissions: string;
  octal: string | null;
}

export type SortKey = "name" | "modified" | "size" | "kind";
export interface Sort {
  key: SortKey;
  asc: boolean;
}

const isWin = (p: string) => /^[A-Za-z]:/.test(p) || (p.includes("\\") && !p.includes("/"));

/** `dir` + `name`, in the path's own style. */
export function joinPath(side: Side, dir: string, name: string): string {
  const sep = side === "local" && isWin(dir) ? "\\" : "/";
  const base = dir.replace(/[\\/]+$/, "");
  return (base === "" && sep === "/" ? "" : base) + sep + name;
}

/** The directory above `path`, or null at a root (`/`, `C:\`). */
export function parentPath(side: Side, path: string): string | null {
  if (side === "local" && isWin(path)) {
    const trimmed = path.replace(/\\+$/, "");
    if (/^[A-Za-z]:$/.test(trimmed)) return null;
    const cut = trimmed.lastIndexOf("\\");
    if (cut === -1) return null;
    const up = trimmed.slice(0, cut);
    return /^[A-Za-z]:$/.test(up) ? `${up}\\` : up;
  }
  const trimmed = path.replace(/\/+$/, "");
  if (trimmed === "") return null;
  const cut = trimmed.lastIndexOf("/");
  return cut <= 0 ? "/" : trimmed.slice(0, cut);
}

/** Breadcrumb segments, root first; each carries the path it opens. */
export function crumbs(side: Side, path: string): { label: string; path: string }[] {
  if (side === "local" && isWin(path)) {
    const parts = path.split("\\").filter(Boolean);
    const drive = parts.shift() ?? "";
    const out = [{ label: drive, path: `${drive}\\` }];
    let at = drive;
    for (const p of parts) {
      at = `${at}\\${p}`;
      out.push({ label: p, path: at });
    }
    return out;
  }
  const out = [{ label: "/", path: "/" }];
  let at = "";
  for (const p of path.split("/").filter(Boolean)) {
    at = `${at}/${p}`;
    out.push({ label: p, path: at });
  }
  return out;
}

/** The Kind column: `folder`, `link`, or the extension. */
export function kindLabel(e: PaneEntry): string {
  if (e.kind === "dir") return "folder";
  if (e.kind === "symlink") return "link";
  if (e.kind === "other") return "special";
  const dot = e.name.lastIndexOf(".");
  return dot > 0 && dot < e.name.length - 1 ? e.name.slice(dot + 1).toLowerCase() : "file";
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * Folders first, then by the chosen column. Keys are extracted once and the
 * sort runs over indices (§6.6: "sort over a pre-extracted key array, never
 * over row structs"). O(n log n).
 */
export function sortEntries(entries: readonly PaneEntry[], sort: Sort): PaneEntry[] {
  const n = entries.length;
  const dir = new Uint8Array(n);
  const num = new Float64Array(n);
  const str: string[] = new Array<string>(n);
  for (let i = 0; i < n; i++) {
    const e = entries[i] as PaneEntry;
    dir[i] = e.kind === "dir" ? 0 : 1;
    if (sort.key === "size") num[i] = e.kind === "dir" ? -1 : e.size;
    else if (sort.key === "modified") num[i] = e.modified ?? -1;
    else if (sort.key === "kind") str[i] = kindLabel(e);
    str[i] ??= e.name;
  }
  const byName = (a: number, b: number) => collator.compare(entries[a]!.name, entries[b]!.name);
  const idx = Array.from({ length: n }, (_, i) => i);
  const sign = sort.asc ? 1 : -1;
  idx.sort((a, b) => {
    if (dir[a] !== dir[b]) return dir[a]! - dir[b]!;
    let c = 0;
    if (sort.key === "size" || sort.key === "modified") c = num[a]! - num[b]!;
    else c = collator.compare(str[a]!, str[b]!);
    return c !== 0 ? sign * c : byName(a, b);
  });
  return idx.map((i) => entries[i] as PaneEntry);
}

/** Hidden files and the filter. Case-insensitive substring. O(n). */
export function visibleEntries(entries: readonly PaneEntry[], filter: string, showHidden: boolean): PaneEntry[] {
  const f = filter.trim().toLowerCase();
  return entries.filter((e) => (showHidden || !e.name.startsWith(".")) && (!f || e.name.toLowerCase().includes(f)));
}

/** A name a file can have: no separator, not `.`/`..`. Returns why not, or null. */
export function badName(name: string, side: Side): string | null {
  if (name.trim() === "") return "a name is required";
  if (name === "." || name === "..") return "that name is reserved";
  if (name.includes("/") || (side === "local" && name.includes("\\"))) return "a name cannot contain a path separator";
  if (name.includes("\0")) return "a name cannot contain a NUL byte";
  return null;
}

/** `"0755"` → 0o755, or null for anything that is not 1–4 octal digits. */
export function parseOctal(s: string): number | null {
  return /^[0-7]{1,4}$/.test(s.trim()) ? parseInt(s.trim(), 8) : null;
}

export function formatOctal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, "0");
}

/** `rwxr-xr-x` for the low nine bits. */
export function modeString(mode: number): string {
  const ch = "rwxrwxrwx";
  let s = "";
  for (let i = 0; i < 9; i++) s += mode & (1 << (8 - i)) ? ch[i] : "-";
  return s;
}

/** A name not already taken in `names`: `New folder`, `New folder 2`, … */
export function freshName(base: string, names: ReadonlySet<string>): string {
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base} ${i}`)) return `${base} ${i}`;
}
