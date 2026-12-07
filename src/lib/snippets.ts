import { invoke } from "@tauri-apps/api/core";

/** Saved commands, `snippets.toml` in the portable config. */
export interface Snippet {
  id: string;
  name: string;
  command: string;
}

export const snippetsList = () => invoke<Snippet[]>("snippets_list");
/** Create or replace by id; returns every snippet. */
export const snippetSave = (snippet: Snippet) => invoke<Snippet[]>("snippet_save", { snippet });
export const snippetDelete = (id: string) => invoke<Snippet[]>("snippet_delete", { id });

/** A file-safe id from a name, unique among `taken`. */
export function snippetId(name: string, taken: readonly string[]): string {
  const base = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "snippet";
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
  return id;
}
