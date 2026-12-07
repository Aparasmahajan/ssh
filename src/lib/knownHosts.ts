import { invoke } from "@tauri-apps/api/core";

/** One `known_hosts` entry, as `core-ssh::known` lists it. */
export interface KnownHost {
  /** 1-based line in the file. */
  line: number;
  /** The host field, or "(hashed)" for a `|1|…` entry. */
  hosts: string;
  hashed: boolean;
  marker: string | null;
  algorithm: string;
  /** `SHA256:…`, empty if the key does not parse. */
  fingerprint: string;
  /** The whole line, sent back on removal to prove it is the same entry. */
  text: string;
}

export interface KnownHosts {
  path: string;
  entries: KnownHost[];
}

export const knownHostsList = () => invoke<KnownHosts>("known_hosts_list");
/** Removes nothing if the line no longer reads `text`. */
export const knownHostsRemove = (e: KnownHost) =>
  invoke<KnownHosts>("known_hosts_remove", { line: e.line, text: e.text });
