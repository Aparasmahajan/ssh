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

export const logOpen = (path: string) => invoke<LogStatus>("log_open", { path });
export const logPoll = (id: number, path: string, follow: boolean) =>
  invoke<LogStatus>("log_poll", { id, path, follow });
export const logLines = (id: number, from: number, count: number) =>
  invoke<string[]>("log_lines", { id, from, count });
export const logSearch = (id: number, query: string, regex: boolean, ignoreCase: boolean) =>
  invoke<LogFound>("log_search", { id, query, regex, ignoreCase });
export const logClose = (id: number) => invoke<void>("log_close", { id });
