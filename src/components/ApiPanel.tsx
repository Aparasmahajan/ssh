import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  apiBody,
  apiCancel,
  apiCollectionDelete,
  apiCollectionSave,
  apiCollections,
  apiSaveBody,
  apiSend,
  diffLines,
  effectiveVars,
  foldDiff,
  fromCurl,
  humanBytes,
  humanMs,
  isCurl,
  jsonLine,
  METHODS,
  missingVars,
  newJob,
  on,
  slug,
  toCurl,
  type ApiRequest,
  type AuthKind,
  type BodyKind,
  type BodyView,
  type Collection,
  type DiffRow,
  type Pair,
  type Sent,
} from "@/lib/api";
import { load, save } from "@/lib/persist";
import { sshConnections, type ConnectionInfo } from "@/lib/remote";
import { copyText } from "@/lib/session";
import { ConfirmButton, ErrorStrip, FilterInput, PaneMessage, ToolButton } from "./ModuleKit";

/**
 * API client (UI_BUILD_GUIDE Step 13, item 4): collection tree, request
 * builder, response viewer with a diff mode.
 *
 * Requests are sent by Rust (crates/core-http): variables are substituted and
 * `vault:` values resolved there, so a secret never enters this page. The
 * response body stays in Rust too; this asks for the view it paints (pretty
 * JSON, text, or a hex dump), at most 4 MiB, and virtualises the lines.
 *
 * Edits are drafts, kept per request until saved (Ctrl+S), so switching
 * between requests loses nothing. Collections are TOML files in
 * `api/collections/`, one per collection.
 */

const ROW = 18;
const HISTORY_MAX = 100;
const ENV_KEY = "api:env";
const SPLIT_KEY = "api:split";

type Key = string; // `${collection}/${request}`
const keyOf = (cid: string, rid: string): Key => `${cid}/${rid}`;

interface Entry {
  key: Key;
  at: number;
  sent: Sent;
  /** The request as typed when it was sent (for "open"). */
  request: ApiRequest;
}

type Selection = { kind: "request"; cid: string; rid: string } | { kind: "collection"; cid: string } | null;

const METHOD_TONE: Record<string, string> = {
  GET: "text-cyan-400",
  POST: "text-accent-500",
  PUT: "text-warn-500",
  PATCH: "text-warn-500",
  DELETE: "text-red-500",
};
const methodTone = (m: string) => METHOD_TONE[m.toUpperCase()] ?? "text-text-mid";

function statusTone(s: number) {
  if (s >= 500) return "text-red-500";
  if (s >= 400) return "text-warn-500";
  if (s >= 300) return "text-text-mid";
  return "text-cyan-400";
}

const INPUT =
  "num rounded border-hairline border-bezel-500 bg-chassis-900 px-2 py-[2px] text-micro text-text-hi " +
  "placeholder:text-text-lo focus:border-accent-500 focus:outline-none";

function blankRequest(name: string, taken: string[]): ApiRequest {
  return { id: slug(name, taken), name, method: "GET", url: "", params: [], headers: [], body_kind: "none" };
}

function without<T>(m: Record<string, T>, k: string): Record<string, T> {
  const next = { ...m };
  delete next[k];
  return next;
}

/** Shallow structural equality, enough to tell a draft from its saved copy. */
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function ApiPanel({ active = true }: { active?: boolean }) {
  const [collections, setCollections] = useState<Collection[]>([]);
  const [selection, setSelection] = useState<Selection>(null);
  const [drafts, setDrafts] = useState<Record<Key, ApiRequest>>({});
  const [envs, setEnvs] = useState<Record<string, string | null>>(() => load(ENV_KEY, {}));
  const [history, setHistory] = useState<Entry[]>([]);
  /** The response shown for each request, and the job in flight. */
  const [shown, setShown] = useState<Record<Key, Entry | undefined>>({});
  const [inflight, setInflight] = useState<Record<Key, number | undefined>>({});
  const [failures, setFailures] = useState<Record<Key, string | undefined>>({});
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [split, setSplit] = useState<number>(() => load(SPLIT_KEY, 0.42));

  useEffect(() => {
    apiCollections()
      .then((all) => {
        setCollections(all);
        const first = all[0];
        const firstReq = first?.requests[0];
        if (first && firstReq) setSelection({ kind: "request", cid: first.id, rid: firstReq.id });
        else if (first) setSelection({ kind: "collection", cid: first.id });
      })
      .catch((e: unknown) => setError(String(e)));
  }, []);
  useEffect(() => save(ENV_KEY, envs), [envs]);
  useEffect(() => save(SPLIT_KEY, split), [split]);

  const collection = selection ? collections.find((c) => c.id === selection.cid) ?? null : null;
  const key = selection?.kind === "request" ? keyOf(selection.cid, selection.rid) : null;
  const saved = selection?.kind === "request" ? collection?.requests.find((r) => r.id === selection.rid) ?? null : null;
  const draft = key ? drafts[key] ?? saved : null;
  const dirty = key !== null && drafts[key] !== undefined && !same(drafts[key], saved);
  const env = collection ? envs[collection.id] ?? null : null;

  const edit = (patch: Partial<ApiRequest>) => {
    if (!key || !draft) return;
    setDrafts((d) => ({ ...d, [key]: { ...draft, ...patch } }));
  };

  const persist = async (c: Collection) => {
    const all = await apiCollectionSave(c);
    setCollections(all);
    return all;
  };

  const saveDraft = async () => {
    if (!key || !draft || !collection) return;
    const exists = collection.requests.some((r) => r.id === draft.id);
    const requests = exists
      ? collection.requests.map((r) => (r.id === draft.id ? draft : r))
      : [...collection.requests, draft];
    try {
      await persist({ ...collection, requests });
      setDrafts((d) => without(d, key));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  };

  const send = useCallback(async () => {
    if (!key || !draft) return;
    if (inflight[key] !== undefined) return;
    const job = newJob();
    setInflight((m) => ({ ...m, [key]: job }));
    setFailures((m) => ({ ...m, [key]: undefined }));
    try {
      const sent = await apiSend(job, draft, effectiveVars(collection, env));
      const entry: Entry = { key, at: Date.now(), sent, request: draft };
      setShown((m) => ({ ...m, [key]: entry }));
      setHistory((h) => [entry, ...h].slice(0, HISTORY_MAX));
    } catch (e) {
      setFailures((m) => ({ ...m, [key]: String(e) }));
    } finally {
      setInflight((m) => ({ ...m, [key]: undefined }));
    }
  }, [key, draft, inflight, collection, env]);

  const cancel = () => {
    const job = key ? inflight[key] : undefined;
    if (job !== undefined) void apiCancel(job);
  };

  const newCollection = async () => {
    const id = slug("my requests", collections.map((c) => c.id));
    try {
      await persist({ id, name: collections.length ? "New collection" : "My requests", requests: [] });
      setSelection({ kind: "collection", cid: id });
    } catch (e) {
      setError(String(e));
    }
  };

  const newRequest = async (cid?: string) => {
    let target = collections.find((c) => c.id === (cid ?? selection?.cid)) ?? collections[0];
    if (!target) {
      const id = "my-requests";
      try {
        await persist({ id, name: "My requests", requests: [] });
      } catch (e) {
        setError(String(e));
        return;
      }
      target = { id, name: "My requests", requests: [] };
    }
    const taken = [...target.requests.map((r) => r.id), ...Object.keys(drafts).filter((k) => k.startsWith(`${target.id}/`)).map((k) => k.slice(target.id.length + 1))];
    const r = blankRequest("New request", taken);
    const k = keyOf(target.id, r.id);
    setDrafts((d) => ({ ...d, [k]: r }));
    setSelection({ kind: "request", cid: target.id, rid: r.id });
  };

  const deleteRequest = async () => {
    if (!key || !collection || selection?.kind !== "request") return;
    setDrafts((d) => without(d, key));
    if (saved) {
      try {
        await persist({ ...collection, requests: collection.requests.filter((r) => r.id !== selection.rid) });
      } catch (e) {
        setError(String(e));
        return;
      }
    }
    setSelection({ kind: "collection", cid: collection.id });
  };

  const duplicate = () => {
    if (!draft || !collection) return;
    const taken = [...collection.requests.map((r) => r.id), ...Object.keys(drafts).map((k) => k.split("/")[1] ?? "")];
    const copy = { ...draft, name: `${draft.name} copy`, id: slug(`${draft.name} copy`, taken) };
    setDrafts((d) => ({ ...d, [keyOf(collection.id, copy.id)]: copy }));
    setSelection({ kind: "request", cid: collection.id, rid: copy.id });
  };

  // Ctrl+Enter sends, Ctrl+S saves, Esc cancels: only while this page shows.
  const keys = useRef({ send, saveDraft, cancel });
  keys.current = { send, saveDraft, cancel };
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key === "Enter") {
        e.preventDefault();
        void keys.current.send();
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void keys.current.saveDraft();
      } else if (e.key === "Escape") {
        keys.current.cancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  const current = key ? shown[key] : undefined;
  const previous = useMemo(
    () => (current ? history.find((h) => h.key === current.key && h.sent.id !== current.sent.id && h.at < current.at) : undefined),
    [history, current],
  );

  // The splitter between the request editor and the response.
  const bodyRef = useRef<HTMLDivElement>(null);
  const startSplit = (e: React.MouseEvent) => {
    e.preventDefault();
    const box = bodyRef.current?.getBoundingClientRect();
    if (!box) return;
    const move = (ev: MouseEvent) => setSplit(Math.min(0.75, Math.max(0.18, (ev.clientY - box.top) / box.height)));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <section className="flex min-w-0 flex-1 overflow-hidden bg-chassis-900" data-testid="api-panel">
      <aside className="flex w-[250px] shrink-0 flex-col border-r-hairline border-bezel-500 bg-chassis-800">
        <div className="flex h-tabstrip shrink-0 items-center gap-2 border-b-hairline border-bezel-500 px-3">
          <span className="font-condensed uppercase text-eyebrow text-text-hi">API</span>
          <span className="ml-auto flex gap-2">
            <button type="button" onClick={() => void newRequest()} className="text-micro text-text-lo hover:text-accent-500" title="New request">
              + request
            </button>
            <button type="button" onClick={() => void newCollection()} className="text-micro text-text-lo hover:text-accent-500" title="New collection">
              + collection
            </button>
          </span>
        </div>
        <div className="shrink-0 px-2 py-1">
          <FilterInput value={filter} onChange={setFilter} placeholder="filter requests" />
        </div>
        <Tree
          collections={collections}
          drafts={drafts}
          filter={filter}
          selection={selection}
          onSelect={setSelection}
          onNewRequest={(cid) => void newRequest(cid)}
        />
        <HistoryList
          history={history}
          onOpen={(h) => {
            const [cid, rid] = h.key.split("/") as [string, string];
            if (!collections.some((c) => c.id === cid)) return;
            setSelection({ kind: "request", cid, rid });
            setShown((m) => ({ ...m, [h.key]: h }));
          }}
        />
      </aside>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <ErrorStrip error={error} onDismiss={() => setError(null)} />
        {selection?.kind === "collection" && collection ? (
          <CollectionEditor
            key={collection.id}
            collection={collection}
            onSave={async (c) => {
              try {
                await persist(c);
                setError(null);
              } catch (e) {
                setError(String(e));
              }
            }}
            onDelete={async () => {
              try {
                const all = await apiCollectionDelete(collection.id);
                setCollections(all);
                setSelection(null);
              } catch (e) {
                setError(String(e));
              }
            }}
          />
        ) : draft && collection && key ? (
          <div ref={bodyRef} className="flex min-h-0 flex-1 flex-col">
            <div style={{ height: `${split * 100}%` }} className="flex min-h-0 flex-col">
              <RequestEditor
                key={key}
                request={draft}
                collection={collection}
                env={env}
                onEnv={(e) => setEnvs((m) => ({ ...m, [collection.id]: e }))}
                dirty={dirty}
                sending={inflight[key] !== undefined}
                onChange={edit}
                onSend={() => void send()}
                onCancel={cancel}
                onSave={() => void saveDraft()}
                onDuplicate={duplicate}
                onDelete={() => void deleteRequest()}
                onError={setError}
              />
            </div>
            <div
              role="separator"
              aria-orientation="horizontal"
              onMouseDown={startSplit}
              className="h-[5px] shrink-0 cursor-row-resize border-y-hairline border-bezel-500 bg-chassis-800 hover:bg-accent-900"
            />
            <ResponseView
              entry={current}
              previous={previous}
              history={history}
              sending={inflight[key] !== undefined}
              failure={failures[key] ?? null}
              onError={setError}
            />
          </div>
        ) : (
          <PaneMessage title={collections.length ? "Pick a request" : "No API requests yet"}>
            <p>
              Requests live in collections, saved as <span className="num">api/collections/*.toml</span> in the config folder,
              so they can be shared and committed. Use <span className="num">{"{{variables}}"}</span> for anything that changes
              per environment, and <span className="num">vault:…</span> values for tokens: they are resolved when the request
              is sent and never shown here.
            </p>
            <p className="mt-2">Paste a cURL command into the URL field to import it.</p>
            <div className="mt-3">
              <ToolButton onClick={() => void newRequest()}>new request</ToolButton>
            </div>
          </PaneMessage>
        )}
      </div>
    </section>
  );
}

/* ---- Tree ------------------------------------------------------------------- */

function Tree({
  collections,
  drafts,
  filter,
  selection,
  onSelect,
  onNewRequest,
}: {
  collections: Collection[];
  drafts: Record<Key, ApiRequest>;
  filter: string;
  selection: Selection;
  onSelect: (s: Selection) => void;
  onNewRequest: (cid: string) => void;
}) {
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const q = filter.trim().toLowerCase();
  return (
    <div className="min-h-0 flex-1 overflow-auto py-1">
      {collections.map((c) => {
        // Saved requests, then drafts not saved yet, each shown as its draft.
        const ids = [...c.requests.map((r) => r.id)];
        for (const k of Object.keys(drafts)) {
          const [cid, rid] = k.split("/");
          if (cid === c.id && rid && !ids.includes(rid)) ids.push(rid);
        }
        const rows = ids
          .map((rid) => {
            const d = drafts[keyOf(c.id, rid)];
            const s = c.requests.find((r) => r.id === rid);
            const r = d ?? s;
            return r ? { r, dirty: d !== undefined && !same(d, s) } : null;
          })
          .filter((x): x is { r: ApiRequest; dirty: boolean } => x !== null)
          .filter(({ r }) => !q || r.name.toLowerCase().includes(q) || r.url.toLowerCase().includes(q));
        if (q && rows.length === 0) return null;
        const isClosed = closed[c.id] && !q;
        const folders = new Map<string, typeof rows>();
        for (const row of rows) {
          const f = row.r.folder ?? "";
          folders.set(f, [...(folders.get(f) ?? []), row]);
        }
        const order = [...folders.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
        const sel = selection?.kind === "collection" && selection.cid === c.id;
        return (
          <div key={c.id}>
            <div className={`group flex items-center gap-1 px-2 py-[3px] ${sel ? "bg-chassis-700" : ""}`}>
              <button
                type="button"
                onClick={() => setClosed((m) => ({ ...m, [c.id]: !m[c.id] }))}
                className="w-3 text-micro text-text-lo"
                aria-label={isClosed ? "Expand" : "Collapse"}
              >
                {isClosed ? "▸" : "▾"}
              </button>
              <button
                type="button"
                onClick={() => onSelect({ kind: "collection", cid: c.id })}
                className="min-w-0 flex-1 truncate text-left text-small text-text-hi"
                title="Collection settings and variables"
              >
                {c.name}
              </button>
              <button
                type="button"
                onClick={() => onNewRequest(c.id)}
                className="text-micro text-text-lo opacity-0 hover:text-accent-500 group-hover:opacity-100"
                title="New request in this collection"
              >
                +
              </button>
            </div>
            {!isClosed &&
              order.map((f) => (
                <div key={f}>
                  {f && <div className="truncate py-[2px] pl-7 pr-2 text-micro text-text-lo">{f}</div>}
                  {(folders.get(f) ?? []).map(({ r, dirty }) => {
                    const active = selection?.kind === "request" && selection.cid === c.id && selection.rid === r.id;
                    return (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => onSelect({ kind: "request", cid: c.id, rid: r.id })}
                        className={`row-hoverable flex w-full items-center gap-2 py-[3px] pr-2 text-left text-small
                                    ${f ? "pl-9" : "pl-6"} ${active ? "bg-chassis-700 text-text-hi" : "text-text-mid"}`}
                        title={r.url}
                      >
                        <span className={`num w-[42px] shrink-0 text-micro ${methodTone(r.method)}`}>{r.method.toUpperCase().slice(0, 6)}</span>
                        <span className="min-w-0 flex-1 truncate">{r.name}</span>
                        {dirty && <span className="text-accent-500" title="Unsaved changes (Ctrl+S)">●</span>}
                      </button>
                    );
                  })}
                </div>
              ))}
          </div>
        );
      })}
    </div>
  );
}

function HistoryList({ history, onOpen }: { history: Entry[]; onOpen: (h: Entry) => void }) {
  if (history.length === 0) return null;
  return (
    <div className="max-h-[35%] shrink-0 overflow-auto border-t-hairline border-bezel-500 py-1">
      <div className="px-3 py-[2px] font-condensed uppercase text-eyebrow text-text-lo">history</div>
      {history.map((h) => (
        <button
          key={h.sent.id}
          type="button"
          onClick={() => onOpen(h)}
          className="row-hoverable flex w-full items-center gap-2 px-3 py-[2px] text-left text-micro text-text-mid"
          title={`${h.sent.sent.method} ${h.sent.sent.url}`}
        >
          <span className={`num w-[28px] shrink-0 ${statusTone(h.sent.response.status)}`}>{h.sent.response.status}</span>
          <span className="num min-w-0 flex-1 truncate">{h.request.name}</span>
          <span className="num shrink-0 text-text-lo">{humanMs(h.sent.response.timing.total_ms)}</span>
        </button>
      ))}
    </div>
  );
}

/* ---- Request editor ------------------------------------------------------------- */

type ReqTab = "params" | "headers" | "body" | "auth" | "settings";

function RequestEditor({
  request: r,
  collection,
  env,
  onEnv,
  dirty,
  sending,
  onChange,
  onSend,
  onCancel,
  onSave,
  onDuplicate,
  onDelete,
  onError,
}: {
  request: ApiRequest;
  collection: Collection;
  env: string | null;
  onEnv: (e: string | null) => void;
  dirty: boolean;
  sending: boolean;
  onChange: (p: Partial<ApiRequest>) => void;
  onSend: () => void;
  onCancel: () => void;
  onSave: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onError: (e: string | null) => void;
}) {
  const [tab, setTab] = useState<ReqTab>("params");
  const envNames = Object.keys(collection.environments ?? {});
  const vars = effectiveVars(collection, env);
  const missing = missingVars(r, vars);
  const count = (ps?: Pair[]) => (ps ?? []).filter((p) => on(p) && p.name.trim()).length;

  const importCurl = (text: string) => {
    try {
      const imported = fromCurl(text);
      onChange({ ...imported, params: imported.params ?? [], headers: imported.headers ?? [] });
      onError(null);
      return true;
    } catch (e) {
      onError(`cURL import: ${String(e instanceof Error ? e.message : e)}`);
      return false;
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b-hairline border-bezel-500 bg-chassis-800 px-3 py-[6px]">
        <input
          value={r.name}
          onChange={(e) => onChange({ name: e.target.value })}
          className="min-w-0 flex-1 bg-transparent text-small text-text-hi focus:outline-none"
          aria-label="Request name"
        />
        <input
          value={r.folder ?? ""}
          onChange={(e) => onChange({ folder: e.target.value })}
          placeholder="folder"
          className={`${INPUT} w-28`}
          aria-label="Folder"
        />
        {envNames.length > 0 && (
          <select
            value={env ?? ""}
            onChange={(e) => onEnv(e.target.value || null)}
            className={`${INPUT} w-40`}
            title="Environment: its variables override the collection's"
          >
            <option value="">no environment</option>
            {envNames.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        )}
        <ToolButton onClick={onSave} disabled={!dirty} title="Save to the collection file (Ctrl+S)">
          {dirty ? "save" : "saved"}
        </ToolButton>
        <ToolButton onClick={() => void copyText(toCurl(r), "clipboard")} title="Copy as cURL ({{variables}} are not expanded)">
          curl
        </ToolButton>
        <ToolButton onClick={onDuplicate}>duplicate</ToolButton>
        <ConfirmButton target={r.id} confirmLabel="delete?" onConfirm={onDelete}>
          delete
        </ConfirmButton>
      </div>

      <div className="flex shrink-0 items-center gap-2 px-3 py-2">
        <select
          value={r.method.toUpperCase()}
          onChange={(e) => onChange({ method: e.target.value })}
          className={`${INPUT} w-[92px] py-[4px] text-small ${methodTone(r.method)}`}
          aria-label="Method"
        >
          {METHODS.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
          {!METHODS.includes(r.method.toUpperCase() as (typeof METHODS)[number]) && <option value={r.method}>{r.method}</option>}
        </select>
        <input
          value={r.url}
          onChange={(e) => onChange({ url: e.target.value })}
          onPaste={(e) => {
            // A pasted cURL command becomes the request. On paste, not on
            // change: typing "curl …" by hand would fail to parse at every
            // keystroke until the command was complete.
            const text = e.clipboardData.getData("text/plain");
            if (isCurl(text)) {
              e.preventDefault();
              importCurl(text);
            }
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.ctrlKey || e.metaKey) return;
            // A typed cURL command imports on Enter instead of sending.
            if (isCurl(r.url)) importCurl(r.url);
            else onSend();
          }}
          placeholder="https://api.example.com/v1/items   or paste a cURL command"
          spellCheck={false}
          className={`${INPUT} min-w-0 flex-1 py-[4px] text-small`}
          aria-label="URL"
        />
        {sending ? (
          <button
            type="button"
            onClick={onCancel}
            className="rounded border-hairline border-red-500 px-4 py-[4px] text-small text-red-500 hover:bg-red-500 hover:text-chassis-900"
          >
            Cancel
          </button>
        ) : (
          <button
            type="button"
            onClick={onSend}
            className="rounded bg-accent-500 px-4 py-[4px] text-small text-chassis-900 hover:opacity-90"
            title="Send (Ctrl+Enter)"
          >
            Send
          </button>
        )}
      </div>
      {missing.length > 0 && (
        <p className="num shrink-0 px-3 pb-1 text-micro text-warn-500">
          not defined{env ? ` in ${env}` : ""}: {missing.map((m) => `{{${m}}}`).join(" ")}
        </p>
      )}

      <div className="flex shrink-0 gap-4 border-b-hairline border-bezel-500 px-3">
        <TabButton active={tab === "params"} onClick={() => setTab("params")} n={count(r.params)}>
          Params
        </TabButton>
        <TabButton active={tab === "headers"} onClick={() => setTab("headers")} n={count(r.headers)}>
          Headers
        </TabButton>
        <TabButton active={tab === "body"} onClick={() => setTab("body")} dot={(r.body_kind ?? "none") !== "none"}>
          Body
        </TabButton>
        <TabButton active={tab === "auth"} onClick={() => setTab("auth")} dot={(r.auth?.kind ?? "none") !== "none"}>
          Auth
        </TabButton>
        <TabButton active={tab === "settings"} onClick={() => setTab("settings")} dot={!!r.via || r.tls === "no-verify"}>
          Settings
        </TabButton>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
        {tab === "params" && (
          <KvTable rows={r.params ?? []} onChange={(params) => onChange({ params })} names="parameter" />
        )}
        {tab === "headers" && <KvTable rows={r.headers ?? []} onChange={(headers) => onChange({ headers })} names="header" />}
        {tab === "body" && <BodyEditor r={r} onChange={onChange} />}
        {tab === "auth" && <AuthEditor r={r} onChange={onChange} />}
        {tab === "settings" && <SettingsEditor r={r} onChange={onChange} />}
      </div>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
  n,
  dot,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  n?: number;
  dot?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`-mb-px border-b-2 py-[5px] text-small ${active ? "border-accent-500 text-text-hi" : "border-transparent text-text-lo hover:text-text-mid"}`}
    >
      {children}
      {n !== undefined && n > 0 && <span className="num ml-1 text-micro text-text-lo">{n}</span>}
      {dot && <span className="ml-1 text-accent-500">•</span>}
    </button>
  );
}

/** Name/value rows; typing in the empty last row adds a row. */
function KvTable({ rows, onChange, names }: { rows: Pair[]; onChange: (rows: Pair[]) => void; names: string }) {
  const all = [...rows, { name: "", value: "" }];
  const set = (i: number, p: Partial<Pair>) => {
    const next = all.map((r, j) => (j === i ? { ...r, ...p } : r));
    // Drop the trailing blank row unless something was typed into it.
    const last = next[next.length - 1];
    onChange(last && !last.name && !last.value ? next.slice(0, -1) : next);
  };
  return (
    <table className="w-full table-fixed text-micro">
      <tbody>
        {all.map((p, i) => {
          const blank = i === rows.length;
          return (
            <tr key={i} className="group">
              <td className="w-6 py-[2px]">
                {!blank && (
                  <input
                    type="checkbox"
                    checked={on(p)}
                    onChange={(e) => set(i, { enabled: e.target.checked })}
                    aria-label={`Send this ${names}`}
                  />
                )}
              </td>
              <td className="w-[38%] py-[2px] pr-2">
                <input
                  value={p.name}
                  onChange={(e) => set(i, { name: e.target.value })}
                  placeholder={blank ? `add ${names}` : "name"}
                  spellCheck={false}
                  className={`${INPUT} w-full ${on(p) ? "" : "opacity-50"}`}
                />
              </td>
              <td className="py-[2px] pr-2">
                <input
                  value={p.value}
                  onChange={(e) => set(i, { value: e.target.value })}
                  placeholder={blank ? "" : "value"}
                  spellCheck={false}
                  className={`${INPUT} w-full ${on(p) ? "" : "opacity-50"}`}
                />
              </td>
              <td className="w-6 py-[2px] text-right">
                {!blank && (
                  <button
                    type="button"
                    onClick={() => onChange(rows.filter((_, j) => j !== i))}
                    className="text-text-lo opacity-0 hover:text-red-500 group-hover:opacity-100"
                    aria-label={`Remove ${names}`}
                  >
                    ×
                  </button>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function BodyEditor({ r, onChange }: { r: ApiRequest; onChange: (p: Partial<ApiRequest>) => void }) {
  const kind = r.body_kind ?? "none";
  const kinds: [BodyKind, string][] = [
    ["none", "none"],
    ["json", "JSON"],
    ["text", "text"],
    ["form", "form"],
  ];
  const [jsonError, setJsonError] = useState<string | null>(null);
  useEffect(() => {
    if (kind !== "json" || !r.body?.trim()) return setJsonError(null);
    // {{variables}} make a body invalid JSON until substituted; check the
    // shape with each one replaced by a number.
    try {
      JSON.parse(r.body.replace(/\{\{[^}]*\}\}/g, "0"));
      setJsonError(null);
    } catch (e) {
      setJsonError(e instanceof Error ? e.message : String(e));
    }
  }, [kind, r.body]);
  return (
    <div className="flex h-full flex-col gap-2">
      <div className="flex items-center gap-3 text-micro">
        {kinds.map(([k, label]) => (
          <label key={k} className="flex items-center gap-1 text-text-mid">
            <input type="radio" checked={kind === k} onChange={() => onChange({ body_kind: k })} />
            {label}
          </label>
        ))}
        {kind === "json" && r.body?.trim() && (
          <button
            type="button"
            onClick={() => {
              try {
                onChange({ body: JSON.stringify(JSON.parse(r.body ?? ""), null, 2) });
              } catch {
                /* invalid or has variables: leave it */
              }
            }}
            className="ml-auto text-text-lo hover:text-accent-500"
          >
            format
          </button>
        )}
      </div>
      {(kind === "json" || kind === "text") && (
        <>
          <textarea
            value={r.body ?? ""}
            onChange={(e) => onChange({ body: e.target.value })}
            spellCheck={false}
            className={`${INPUT} min-h-[80px] flex-1 resize-none py-1 leading-[18px]`}
            placeholder={kind === "json" ? '{\n  "name": "{{name}}"\n}' : ""}
            onKeyDown={(e) => {
              if (e.key === "Tab") {
                e.preventDefault();
                const t = e.currentTarget;
                const s = t.selectionStart;
                onChange({ body: `${t.value.slice(0, s)}  ${t.value.slice(t.selectionEnd)}` });
                requestAnimationFrame(() => t.setSelectionRange(s + 2, s + 2));
              }
            }}
          />
          {jsonError && <p className="num text-micro text-warn-500">not valid JSON: {jsonError}</p>}
        </>
      )}
      {kind === "form" && <KvTable rows={r.form ?? []} onChange={(form) => onChange({ form })} names="field" />}
      {kind === "none" && <p className="text-micro text-text-lo">No body.</p>}
    </div>
  );
}

function AuthEditor({ r, onChange }: { r: ApiRequest; onChange: (p: Partial<ApiRequest>) => void }) {
  const a = r.auth ?? { kind: "none" as AuthKind };
  const set = (p: Partial<NonNullable<ApiRequest["auth"]>>) => onChange({ auth: { ...a, ...p } });
  const field = (label: string, value: string, onValue: (v: string) => void, placeholder: string) => (
    <label className="flex items-center gap-2 text-micro text-text-mid">
      <span className="w-20">{label}</span>
      <input value={value} onChange={(e) => onValue(e.target.value)} placeholder={placeholder} spellCheck={false} className={`${INPUT} w-80`} />
    </label>
  );
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3 text-micro">
        {(["none", "basic", "bearer"] as AuthKind[]).map((k) => (
          <label key={k} className="flex items-center gap-1 text-text-mid">
            <input type="radio" checked={a.kind === k} onChange={() => set({ kind: k })} />
            {k === "none" ? "none" : k === "basic" ? "Basic" : "Bearer token"}
          </label>
        ))}
      </div>
      {a.kind === "basic" && (
        <>
          {field("user", a.user ?? "", (user) => set({ user }), "user or {{user}}")}
          {field("password", a.password ?? "", (password) => set({ password }), "vault:api/password or {{password}}")}
        </>
      )}
      {a.kind === "bearer" && field("token", a.token ?? "", (token) => set({ token }), "vault:api/token or {{token}}")}
      {a.kind !== "none" && (
        <p className="max-w-xl text-micro text-text-lo">
          Saved only as a <span className="num">vault:</span> reference or a <span className="num">{"{{variable}}"}</span>: collection files
          are meant to be synced and committed. A literal value can be sent, but not saved. An Authorization header set under
          Headers takes precedence.
        </p>
      )}
    </div>
  );
}

function SettingsEditor({ r, onChange }: { r: ApiRequest; onChange: (p: Partial<ApiRequest>) => void }) {
  const [hosts, setHosts] = useState<ConnectionInfo[]>([]);
  useEffect(() => {
    sshConnections().then(setHosts).catch(() => setHosts([]));
  }, []);
  const viaKnown = !r.via || hosts.some((h) => h.key === r.via);
  return (
    <div className="space-y-3 text-micro text-text-mid">
      <label className="flex items-center gap-2">
        <span className="w-32">TLS certificate</span>
        <select value={r.tls || "verify"} onChange={(e) => onChange({ tls: e.target.value as ApiRequest["tls"] & string })} className={`${INPUT} w-48`}>
          <option value="verify">verify (default)</option>
          <option value="no-verify">do not verify</option>
        </select>
        {r.tls === "no-verify" && <span className="text-warn-500">encrypted, but not proof of who answers</span>}
      </label>
      <label className="flex items-center gap-2">
        <span className="w-32">Follow redirects</span>
        <input type="checkbox" checked={!r.no_redirects} onChange={(e) => onChange({ no_redirects: !e.target.checked })} />
        <span className="text-text-lo">up to 10; credentials are dropped when a redirect leaves the origin</span>
      </label>
      <label className="flex items-center gap-2">
        <span className="w-32">Timeout</span>
        <input
          type="number"
          min={0}
          value={r.timeout_ms ? r.timeout_ms / 1000 : ""}
          placeholder="30"
          onChange={(e) => onChange({ timeout_ms: Math.max(0, Math.round(Number(e.target.value) * 1000)) })}
          className={`${INPUT} w-20`}
        />
        <span>seconds</span>
      </label>
      <label className="flex items-center gap-2">
        <span className="w-32">Send from</span>
        <select value={r.via ?? ""} onChange={(e) => onChange({ via: e.target.value })} className={`${INPUT} w-72`}>
          <option value="">this machine</option>
          {hosts.map((h) => (
            <option key={h.key} value={h.key}>
              {h.key}
            </option>
          ))}
          {!viaKnown && <option value={r.via}>{r.via} (not connected)</option>}
        </select>
      </label>
      <p className="max-w-xl text-text-lo">
        Sending from a connected SSH host opens a channel on its existing connection: the request leaves from that server, so{" "}
        <span className="num">localhost</span> means the server, and an internal API behind a bastion needs no port forward.
      </p>
    </div>
  );
}

/* ---- Collection editor --------------------------------------------------------------- */

function CollectionEditor({
  collection,
  onSave,
  onDelete,
}: {
  collection: Collection;
  onSave: (c: Collection) => Promise<void>;
  onDelete: () => void;
}) {
  const [name, setName] = useState(collection.name);
  const [envs, setEnvs] = useState<string[]>(() => Object.keys(collection.environments ?? {}));
  /** Variable rows: name, base value, one value per environment. */
  const [rows, setRows] = useState<{ name: string; base: string; env: Record<string, string> }[]>(() => {
    const names = new Set([
      ...Object.keys(collection.variables ?? {}),
      ...Object.values(collection.environments ?? {}).flatMap((e) => Object.keys(e)),
    ]);
    return [...names].sort().map((n) => ({
      name: n,
      base: collection.variables?.[n] ?? "",
      env: Object.fromEntries(Object.entries(collection.environments ?? {}).flatMap(([e, vs]) => (n in vs ? [[e, vs[n] ?? ""]] : []))),
    }));
  });
  const [newEnv, setNewEnv] = useState("");

  const build = (): Collection => {
    const variables: Record<string, string> = {};
    const environments: Record<string, Record<string, string>> = Object.fromEntries(envs.map((e) => [e, {}]));
    for (const r of rows) {
      const n = r.name.trim();
      if (!n) continue;
      if (r.base !== "") variables[n] = r.base;
      for (const e of envs) {
        const v = r.env[e];
        if (v !== undefined && v !== "") environments[e]![n] = v;
      }
    }
    return { ...collection, name: name.trim() || collection.name, variables, environments };
  };
  const changed = !same(build(), { ...collection, variables: collection.variables ?? {}, environments: collection.environments ?? {} });
  const all = [...rows, { name: "", base: "", env: {} as Record<string, string> }];
  const setRow = (i: number, p: Partial<(typeof rows)[number]>) => {
    const next = all.map((r, j) => (j === i ? { ...r, ...p } : r));
    const last = next[next.length - 1];
    setRows(last && !last.name && !last.base && Object.values(last.env).every((v) => !v) ? next.slice(0, -1) : next);
  };

  return (
    <div className="min-h-0 flex-1 overflow-auto p-4">
      <div className="mb-4 flex items-center gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} className={`${INPUT} w-72 py-[4px] text-small`} aria-label="Collection name" />
        <span className="num text-micro text-text-lo">api/collections/{collection.id}.toml</span>
        <span className="ml-auto flex gap-2">
          <ToolButton onClick={() => void onSave(build())} disabled={!changed}>
            {changed ? "save" : "saved"}
          </ToolButton>
          <ConfirmButton target={collection.id} confirmLabel="delete collection?" onConfirm={onDelete}>
            delete
          </ConfirmButton>
        </span>
      </div>

      <div className="mb-2 flex items-center gap-2">
        <span className="font-condensed uppercase text-eyebrow text-text-hi">variables</span>
        <span className="text-micro text-text-lo">
          {"{{name}}"} in a request. An environment&apos;s value overrides the base value. Use <span className="num">vault:…</span> for secrets.
        </span>
      </div>
      <table className="w-full table-fixed text-micro">
        <thead>
          <tr className="text-left text-text-lo">
            <th className="w-[22%] pb-1 font-normal">name</th>
            <th className="pb-1 font-normal">base</th>
            {envs.map((e) => (
              <th key={e} className="pb-1 font-normal">
                <span className="flex items-center gap-1">
                  {e}
                  <button
                    type="button"
                    onClick={() => setEnvs((l) => l.filter((x) => x !== e))}
                    className="text-text-lo hover:text-red-500"
                    aria-label={`Remove environment ${e}`}
                  >
                    ×
                  </button>
                </span>
              </th>
            ))}
            <th className="w-40 pb-1 font-normal">
              <input
                value={newEnv}
                onChange={(e) => setNewEnv(e.target.value.replace(/[^A-Za-z0-9_.-]/g, ""))}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && newEnv && !envs.includes(newEnv)) {
                    setEnvs((l) => [...l, newEnv]);
                    setNewEnv("");
                  }
                }}
                placeholder="+ environment"
                className={`${INPUT} w-full`}
              />
            </th>
          </tr>
        </thead>
        <tbody>
          {all.map((r, i) => (
            <tr key={i}>
              <td className="py-[2px] pr-2">
                <input value={r.name} onChange={(e) => setRow(i, { name: e.target.value })} placeholder={i === rows.length ? "add variable" : ""} spellCheck={false} className={`${INPUT} w-full`} />
              </td>
              <td className="py-[2px] pr-2">
                <input value={r.base} onChange={(e) => setRow(i, { base: e.target.value })} spellCheck={false} className={`${INPUT} w-full`} />
              </td>
              {envs.map((e) => (
                <td key={e} className="py-[2px] pr-2">
                  <input
                    value={r.env[e] ?? ""}
                    onChange={(ev) => setRow(i, { env: { ...r.env, [e]: ev.target.value } })}
                    placeholder={r.base}
                    spellCheck={false}
                    className={`${INPUT} w-full`}
                  />
                </td>
              ))}
              <td />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ---- Response ------------------------------------------------------------------------ */

type ResTab = "body" | "headers" | "timing" | "request" | "diff";

function ResponseView({
  entry,
  previous,
  history,
  sending,
  failure,
  onError,
}: {
  entry: Entry | undefined;
  previous: Entry | undefined;
  history: Entry[];
  sending: boolean;
  failure: string | null;
  onError: (e: string | null) => void;
}) {
  const [tab, setTab] = useState<ResTab>("body");
  const [pretty, setPretty] = useState(true);
  if (!entry) {
    return (
      <div className="flex min-h-0 flex-1 items-start p-4 text-small text-text-lo">
        {sending ? "Sending…" : failure ? <span className="num whitespace-pre-wrap text-red-500">{failure}</span> : "Send the request to see the response here."}
      </div>
    );
  }
  const { response: res, sent } = entry.sent;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b-hairline border-bezel-500 bg-chassis-800 px-3 py-[5px] text-micro">
        <span className={`num text-small ${statusTone(res.status)}`}>
          {res.status} {res.reason}
        </span>
        <span className="num text-text-mid">{humanMs(res.timing.total_ms)}</span>
        <span className="num text-text-mid" title={`${humanBytes(res.wire_size)} on the wire${res.encoding ? ` (${res.encoding})` : ""}`}>
          {humanBytes(entry.sent.body_size)}
          {res.encoding && <span className="text-text-lo"> · {res.encoding} {humanBytes(res.wire_size)}</span>}
        </span>
        {res.redirects.length > 0 && <span className="text-text-lo">{res.redirects.length} redirect{res.redirects.length > 1 ? "s" : ""}</span>}
        {res.tls && <span className={`num truncate ${res.tls.includes("not verified") ? "text-warn-500" : "text-text-lo"}`}>{res.tls}</span>}
        {sending && <span className="text-accent-500">sending…</span>}
        {failure && <span className="num truncate text-red-500" title={failure}>{failure}</span>}
        <span className="num ml-auto truncate text-text-lo" title={res.remote}>
          {res.remote}
        </span>
      </div>
      {(res.truncated || res.decode_error) && (
        <p className="num shrink-0 border-b-hairline border-bezel-500 px-3 py-[3px] text-micro text-warn-500">
          {res.truncated && "The body was larger than 32 MB and was cut there. "}
          {res.decode_error}
        </p>
      )}
      <div className="flex shrink-0 items-center gap-4 border-b-hairline border-bezel-500 px-3">
        <TabButton active={tab === "body"} onClick={() => setTab("body")}>
          Body
        </TabButton>
        <TabButton active={tab === "headers"} onClick={() => setTab("headers")} n={res.headers.length}>
          Headers
        </TabButton>
        <TabButton active={tab === "timing"} onClick={() => setTab("timing")}>
          Timing
        </TabButton>
        <TabButton active={tab === "request"} onClick={() => setTab("request")}>
          Request
        </TabButton>
        <TabButton active={tab === "diff"} onClick={() => setTab("diff")}>
          Diff
        </TabButton>
        {tab === "body" && (
          <span className="ml-auto flex items-center gap-2 text-micro">
            <label className="flex items-center gap-1 text-text-lo">
              <input type="checkbox" checked={pretty} onChange={(e) => setPretty(e.target.checked)} />
              pretty
            </label>
            <ToolButton
              onClick={() =>
                void apiSaveBody(entry.sent.id)
                  .then((p) => {
                    onError(null);
                    alertSaved(p);
                  })
                  .catch((e: unknown) => onError(String(e)))
              }
              title="Save the whole body to Downloads"
            >
              save
            </ToolButton>
          </span>
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {tab === "body" && <BodyPane id={entry.sent.id} pretty={pretty} onError={onError} />}
        {tab === "headers" && <HeaderList headers={res.headers} />}
        {tab === "timing" && <TimingPane entry={entry} />}
        {tab === "request" && (
          <div className="min-h-0 flex-1 overflow-auto p-3 text-micro">
            <p className="num mb-2 break-all text-text-hi">
              <span className={methodTone(sent.method)}>{sent.method}</span> {sent.url}
            </p>
            {sent.via && <p className="num mb-2 text-text-lo">sent from {sent.via}</p>}
            <HeaderList headers={sent.headers} bare />
            <p className="num mt-2 text-text-lo">
              body: {humanBytes(sent.body_size)}. Values from the vault are shown as •••.
            </p>
            {res.redirects.length > 0 && (
              <div className="mt-3">
                <p className="mb-1 text-text-lo">redirects</p>
                {res.redirects.map((h, i) => (
                  <p key={i} className="num break-all text-text-mid">
                    <span className={statusTone(h.status)}>{h.status}</span> {h.url}
                  </p>
                ))}
                <p className="num break-all text-text-hi">
                  <span className={statusTone(res.status)}>{res.status}</span> {res.url}
                </p>
              </div>
            )}
          </div>
        )}
        {tab === "diff" && <DiffPane entry={entry} previous={previous} history={history} onError={onError} />}
      </div>
    </div>
  );
}

function alertSaved(path: string) {
  // A transient note is enough; the file is in Downloads.
  const el = document.createElement("div");
  el.textContent = `saved ${path}`;
  el.className = "num fixed bottom-10 right-4 z-50 rounded border-hairline border-bezel-500 bg-chassis-800 px-3 py-1 text-micro text-text-hi";
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), 3000);
}

function HeaderList({ headers, bare }: { headers: [string, string][]; bare?: boolean }) {
  return (
    <div className={bare ? "" : "min-h-0 flex-1 overflow-auto p-3"}>
      <table className="w-full text-micro">
        <tbody>
          {headers.map(([k, v], i) => (
            <tr key={i} className="align-top">
              <td className="num w-[30%] py-[1px] pr-3 text-text-mid">{k}</td>
              <td className="num select-text break-all py-[1px] text-text-hi">{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TimingPane({ entry }: { entry: Entry }) {
  const t = entry.sent.response.timing;
  const stages: [string, number | null, string][] = [
    ["DNS lookup", t.dns_ms, "bg-text-lo"],
    [entry.sent.sent.via ? "SSH channel open" : "TCP connect", t.connect_ms, "bg-text-mid"],
    ["TLS handshake", t.tls_ms, "bg-violet-400"],
    ["Waiting (TTFB)", t.wait_ms, "bg-accent-500"],
    ["Download", t.download_ms, "bg-cyan-400"],
  ];
  const lastHop = stages.reduce((s, [, v]) => s + (v ?? 0), 0);
  const redirects = Math.max(0, t.total_ms - lastHop);
  const total = Math.max(t.total_ms, 0.001);
  let offset = redirects;
  return (
    <div className="min-h-0 flex-1 overflow-auto p-3 text-micro">
      {redirects > 0.5 && (
        <Bar label={`${entry.sent.response.redirects.length} redirect(s)`} ms={redirects} start={0} total={total} tone="bg-bezel-500" />
      )}
      {stages.map(([label, v, tone]) => {
        if (v === null) return <Bar key={label} label={label} ms={null} start={0} total={total} tone={tone} />;
        const bar = <Bar key={label} label={label} ms={v} start={offset} total={total} tone={tone} />;
        offset += v;
        return bar;
      })}
      <div className="num mt-2 flex gap-2 border-t-hairline border-bezel-500 pt-2 text-text-hi">
        <span className="w-36">Total</span>
        <span>{humanMs(t.total_ms)}</span>
      </div>
      <p className="mt-3 max-w-xl text-text-lo">
        One fresh connection per request, so every stage is real: DNS against the system resolver, TCP_NODELAY on the socket. Waiting is
        the server&apos;s time plus one round trip.
      </p>
    </div>
  );
}

function Bar({ label, ms, start, total, tone }: { label: string; ms: number | null; start: number; total: number; tone: string }) {
  return (
    <div className="flex items-center gap-2 py-[3px]">
      <span className="w-36 text-text-mid">{label}</span>
      <span className="num w-20 text-right text-text-hi">{ms === null ? "—" : humanMs(ms)}</span>
      <span className="relative h-[8px] flex-1 bg-chassis-800">
        {ms !== null && (
          <span
            className={`absolute top-0 h-full ${tone}`}
            style={{ left: `${(start / total) * 100}%`, width: `max(1px, ${(ms / total) * 100}%)` }}
          />
        )}
      </span>
    </div>
  );
}

/** Body views fetched from Rust, newest few kept. */
const bodyCache = new Map<string, BodyView>();
function cachedBody(id: number, pretty: boolean): Promise<BodyView> {
  const k = `${id}:${pretty}`;
  const hit = bodyCache.get(k);
  if (hit) return Promise.resolve(hit);
  return apiBody(id, pretty).then((v) => {
    bodyCache.set(k, v);
    while (bodyCache.size > 12) {
      const first = bodyCache.keys().next().value;
      if (first === undefined) break;
      bodyCache.delete(first);
    }
    return v;
  });
}

function BodyPane({ id, pretty, onError }: { id: number; pretty: boolean; onError: (e: string | null) => void }) {
  const [view, setView] = useState<BodyView | null>(null);
  const [find, setFind] = useState("");
  const [at, setAt] = useState(0);
  useEffect(() => {
    let live = true;
    setView(null);
    cachedBody(id, pretty)
      .then((v) => live && setView(v))
      .catch((e: unknown) => live && onError(String(e)));
    return () => {
      live = false;
    };
  }, [id, pretty, onError]);

  const lines = useMemo(() => (view ? view.text.replace(/\n$/, "").split("\n") : []), [view]);
  const needle = find.toLowerCase();
  // O(lines) per change of the search text; never per frame.
  const matches = useMemo(() => {
    if (!needle) return [];
    const out: number[] = [];
    lines.forEach((l, i) => l.toLowerCase().includes(needle) && out.push(i));
    return out;
  }, [lines, needle]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({ count: lines.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW, overscan: 20 });
  const go = (n: number) => {
    if (!matches.length) return;
    const i = ((n % matches.length) + matches.length) % matches.length;
    setAt(i);
    virtualizer.scrollToIndex(matches[i]!, { align: "center" });
  };
  // Typing jumps to the first match, as a browser's find does.
  const goRef = useRef(go);
  goRef.current = go;
  useEffect(() => {
    setAt(0);
    if (matches.length) goRef.current(0);
  }, [matches]);

  if (!view) return <div className="p-3 text-micro text-text-lo">loading…</div>;
  if (view.total === 0) return <div className="p-3 text-micro text-text-lo">Empty body.</div>;
  const gutter = String(lines.length).length;
  const current = matches[at];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className="flex shrink-0 items-center gap-2 px-3 py-1 text-micro"
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            go(at + (e.shiftKey ? -1 : 1));
          }
        }}
      >
        <FilterInput value={find} onChange={setFind} placeholder="find in body" />
        {needle && (
          <>
            <span className="num text-text-lo">{matches.length ? `${at + 1}/${matches.length}` : "no matches"}</span>
            <ToolButton onClick={() => go(at - 1)} disabled={!matches.length}>
              ↑
            </ToolButton>
            <ToolButton onClick={() => go(at + 1)} disabled={!matches.length}>
              ↓
            </ToolButton>
          </>
        )}
        <span className="num ml-auto text-text-lo">
          {view.kind === "hex" ? "binary · hex" : view.kind}
          {view.cut && ` · showing the first ${humanBytes(view.text.length)} of ${humanBytes(view.total)}; save for the rest`}
        </span>
        <ToolButton onClick={() => void copyText(view.text, "clipboard")} title="Copy what is shown">
          copy
        </ToolButton>
      </div>
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto font-mono text-micro">
        <div style={{ height: virtualizer.getTotalSize(), position: "relative", minWidth: "100%" }} className="w-max">
          {virtualizer.getVirtualItems().map((v) => {
            const line = lines[v.index] ?? "";
            return (
              <div
                key={v.index}
                className={`absolute left-0 flex min-w-full whitespace-pre pr-4 ${v.index === current ? "bg-accent-900" : ""}`}
                style={{ top: v.start, height: ROW, lineHeight: `${ROW}px` }}
              >
                <span className="num select-none pl-2 pr-3 text-right text-text-lo" style={{ width: `${gutter + 2}ch` }}>
                  {v.index + 1}
                </span>
                <span className="select-text">{view.kind === "json" ? <JsonText line={line} needle={needle} /> : <Marked text={line} needle={needle} />}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const TOK: Record<string, string> = {
  key: "text-text-hi",
  str: "text-cyan-400",
  num: "text-accent-500",
  lit: "text-warn-500",
  punct: "text-text-lo",
  ws: "",
};

function JsonText({ line, needle }: { line: string; needle: string }) {
  const toks = jsonLine(line);
  // A match across tokens (`"id": 7`) cannot be marked token by token: mark
  // the plain line instead of losing the highlight.
  if (needle && line.toLowerCase().includes(needle) && !toks.some((t) => t.s.toLowerCase().includes(needle))) {
    return <Marked text={line} needle={needle} />;
  }
  return (
    <>
      {toks.map((t, i) => (
        <span key={i} className={TOK[t.t]}>
          <Marked text={t.s} needle={needle} />
        </span>
      ))}
    </>
  );
}

function Marked({ text, needle }: { text: string; needle: string }) {
  if (!needle) return <>{text}</>;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let i = 0;
  for (let j = lower.indexOf(needle); j >= 0; j = lower.indexOf(needle, i)) {
    parts.push(text.slice(i, j), <mark key={j} className="bg-warn-500 text-chassis-900">{text.slice(j, j + needle.length)}</mark>);
    i = j + needle.length;
  }
  parts.push(text.slice(i));
  return <>{parts}</>;
}

function DiffPane({
  entry,
  previous,
  history,
  onError,
}: {
  entry: Entry;
  previous: Entry | undefined;
  history: Entry[];
  onError: (e: string | null) => void;
}) {
  const others = history.filter((h) => h.sent.id !== entry.sent.id);
  const [baseId, setBaseId] = useState<number | null>(previous?.sent.id ?? null);
  useEffect(() => setBaseId(previous?.sent.id ?? null), [previous, entry.sent.id]);
  const base = others.find((h) => h.sent.id === baseId);
  const [texts, setTexts] = useState<[string, string] | null>(null);
  useEffect(() => {
    if (!base) return setTexts(null);
    let live = true;
    setTexts(null);
    Promise.all([cachedBody(base.sent.id, true), cachedBody(entry.sent.id, true)])
      .then(([a, b]) => live && setTexts([a.text, b.text]))
      .catch((e: unknown) => live && onError(String(e)));
    return () => {
      live = false;
    };
  }, [base, entry.sent.id, onError]);
  const diff = useMemo(() => (texts ? diffLines(texts[0], texts[1]) : null), [texts]);
  const rows: DiffRow[] = useMemo(() => (diff ? foldDiff(diff.ops) : []), [diff]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW, overscan: 20 });

  const label = (h: Entry) => `${new Date(h.at).toLocaleTimeString()} · ${h.sent.response.status} · ${h.request.name}`;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 px-3 py-1 text-micro text-text-mid">
        <span>compare with</span>
        <select value={baseId ?? ""} onChange={(e) => setBaseId(e.target.value ? Number(e.target.value) : null)} className={`${INPUT} w-80`}>
          <option value="">choose an earlier response</option>
          {others.map((h) => (
            <option key={h.sent.id} value={h.sent.id}>
              {label(h)}
            </option>
          ))}
        </select>
        {diff && !diff.tooLarge && (
          <span className="num">
            <span className="text-cyan-400">+{diff.added}</span> <span className="text-red-500">−{diff.removed}</span>
          </span>
        )}
      </div>
      {!base ? (
        <p className="p-3 text-micro text-text-lo">
          Send the request again, or pick any earlier response from the history, to see what changed. JSON is compared pretty-printed, so
          formatting differences do not count.
        </p>
      ) : !diff ? (
        <p className="p-3 text-micro text-text-lo">loading…</p>
      ) : diff.tooLarge ? (
        <p className="p-3 text-micro text-warn-500">The two bodies are too different to diff line by line.</p>
      ) : diff.added + diff.removed === 0 ? (
        <p className="p-3 text-micro text-text-mid">The bodies are identical.</p>
      ) : (
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto font-mono text-micro">
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }} className="w-max min-w-full">
            {virtualizer.getVirtualItems().map((v) => {
              const r = rows[v.index]!;
              const style = { top: v.start, height: ROW, lineHeight: `${ROW}px` };
              if (r.kind === "gap") {
                return (
                  <div key={v.index} className="absolute left-0 w-full bg-chassis-800 pl-2 text-text-lo" style={style}>
                    ⋯ {r.hidden} unchanged line{r.hidden > 1 ? "s" : ""}
                  </div>
                );
              }
              // Theme colours are CSS variables, so no alpha modifiers: a tinted
              // row is the darker chassis, the sign and colour carry the meaning.
              const tone = r.kind === "add" ? "bg-chassis-800 text-cyan-400" : r.kind === "del" ? "bg-chassis-800 text-red-500" : "text-text-mid";
              return (
                <div key={v.index} className={`absolute left-0 flex w-full whitespace-pre pr-4 ${tone}`} style={style}>
                  <span className="num w-12 select-none pr-2 text-right text-text-lo">{r.kind !== "add" ? r.a + 1 : ""}</span>
                  <span className="num w-12 select-none pr-2 text-right text-text-lo">{r.kind !== "del" ? r.b + 1 : ""}</span>
                  <span className="w-4 select-none">{r.kind === "add" ? "+" : r.kind === "del" ? "−" : " "}</span>
                  <span className="select-text">{r.text}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
