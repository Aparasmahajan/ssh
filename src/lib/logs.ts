import { invoke } from "@tauri-apps/api/core";

/** An open log file (crates/app/src/logs.rs, engine crates/core-log). */
export interface LogStatus {
  id: number;
  path: string;
  size: number;
  /** Lines known so far; all of them once `indexed`. */
  lines: number;
  indexed: boolean;
}

export interface LogFound {
  /** Matching line numbers, ascending, at most 10,000. */
  lines: number[];
  /** Matching lines in the whole file. */
  total: number;
  truncated: boolean;
  ms: number;
}

/** A styled run of `LogLine.text`, in UTF-16 units (JS string indices). */
export interface LogSpan {
  s: number;
  e: number;
  fg?: string;
  bg?: string;
  /** core-term style flags: see `FLAG`. */
  f?: number;
}

/** One line: its number in the file, text with ANSI escapes removed, and
 *  the colours those escapes asked for (parsed in Rust by the terminal's
 *  own parser). */
export interface LogLine {
  n: number;
  text: string;
  spans?: LogSpan[];
}

/** What the page is showing: the whole file, or a filtered view of it. */
export interface LogView {
  rows: number;
  total: number;
  filtered: boolean;
  truncated: boolean;
  ms: number;
}

/** Severity bits (core-log `level`). */
export const LEVEL = { error: 1, warn: 2, info: 4, debug: 8 } as const;

/** core-term `style::flags`. */
export const FLAG = { bold: 1, dim: 2, italic: 4, underline: 8, strike: 128 } as const;

export const logOpen = (path: string) => invoke<LogStatus>("log_open", { path });
export const logPoll = (id: number, path: string, follow: boolean) =>
  invoke<LogStatus>("log_poll", { id, path, follow });
/** Rows `from .. from + count` of the current view (the file, or the filter). */
export const logLines = (id: number, from: number, count: number) =>
  invoke<LogLine[]>("log_lines", { id, from, count });
/** Line `n` whole (to 1 MiB), for the details view. */
export const logLine = (id: number, n: number) => invoke<LogLine | null>("log_line", { id, n });
export const logSearch = (id: number, query: string, regex: boolean, ignoreCase: boolean) =>
  invoke<LogFound>("log_search", { id, query, regex, ignoreCase });
/** Show only matching lines; an empty query and no levels shows everything. */
export const logFilter = (id: number, query: string, regex: boolean, ignoreCase: boolean, levels: number) =>
  invoke<LogView>("log_filter", { id, query, regex, ignoreCase, levels });
/** The view row at which line `n` is (or the next line in the view after it). */
export const logPosition = (id: number, n: number) => invoke<number>("log_position", { id, n });
/** First line stamped at or after an ISO-8601 time, if any. */
export const logSeekTime = (id: number, ts: string) => invoke<number | null>("log_seek_time", { id, ts });
export const logClose = (id: number) => invoke<void>("log_close", { id });
