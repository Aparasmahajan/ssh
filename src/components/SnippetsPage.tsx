import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { snippetDelete, snippetId, snippetSave, snippetsList, type Snippet } from "@/lib/snippets";
import { useSessions } from "@/state/sessions";
import { usePanes } from "@/state/panes";
import { sessionOf } from "@/state/terminals";
import { writeSession } from "@/lib/session";
import { IconPlay, IconPlus, IconSnippet, IconTerminal } from "./icons";
import {
  Body,
  CardAction,
  CardGrid,
  DeleteButton,
  EmptyState,
  ItemCard,
  Labelled,
  Page,
  PanelCard,
  PrimaryButton,
  SearchBar,
  Section,
  SecondaryButton,
  SidePanel,
  TextField,
  Toolbar,
} from "./PageKit";

/**
 * Snippets: saved commands, sent to an open terminal.
 *
 * "Paste" types the command into the terminal and stops; "Run" also presses
 * Enter. Text goes through the same paste path as the clipboard, so the
 * native side applies bracketed paste and line endings, and a multi-line
 * snippet pasted into a shell that supports it is not executed line by line.
 *
 * The target is the focused pane of the chosen terminal tab.
 */
export function SnippetsPage() {
  const [all, setAll] = useState<Snippet[]>([]);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Snippet | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const tabs = useSessions((s) => s.tabs);
  const terminals = tabs.filter((t) => t.kind === "shell" && !t.source);
  const [target, setTarget] = useState<string>("");
  const targetTab = terminals.find((t) => t.id === target) ?? terminals[terminals.length - 1] ?? null;

  const load = useCallback(() => {
    snippetsList().then(setAll).catch((e: unknown) => setError(String(e)));
  }, []);
  useEffect(load, [load]);

  const q = query.trim().toLowerCase();
  const shown = all.filter((s) => !q || s.name.toLowerCase().includes(q) || s.command.toLowerCase().includes(q));

  const send = async (s: Snippet, enter: boolean) => {
    setError(null);
    setNote(null);
    if (!targetTab) return setError("Open a terminal first: snippets are sent to an open terminal tab.");
    const pane = usePanes.getState().focused[targetTab.id];
    const id = pane ? sessionOf(pane) : null;
    if (id === null) return setError(`${targetTab.title} has not started yet: open the tab once, then try again.`);
    try {
      await invoke<void>("session_paste_text", { ids: [id], text: s.command });
      if (enter) await writeSession(id, new Uint8Array([13]));
      useSessions.getState().activate(targetTab.id);
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <Page>
        <SearchBar value={query} onChange={setQuery} placeholder="Search snippets…" />
        <Toolbar>
          <button
            type="button"
            onClick={() => setEditing({ id: "", name: "", command: "" })}
            className="flex h-10 items-center gap-2 rounded bg-chassis-700 px-4 text-base font-medium text-text-hi transition-colors duration-hover hover:bg-field-500"
          >
            <IconPlus /> New snippet
          </button>
          <label className="ml-auto flex items-center gap-2 text-small text-text-mid">
            <IconTerminal />
            Send to
            <select
              value={targetTab?.id ?? ""}
              onChange={(e) => setTarget(e.target.value)}
              disabled={terminals.length === 0}
              aria-label="Terminal to send snippets to"
              className="h-9 max-w-[240px] rounded border-hairline border-field-500 bg-chassis-800 px-2 text-small text-text-hi focus:border-accent-500 focus:outline-none disabled:opacity-50"
            >
              {terminals.length === 0 && <option value="">no open terminal</option>}
              {terminals.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>
          </label>
        </Toolbar>
        {(error || note) && (
          <p className={`num mx-6 mb-3 rounded border-hairline p-2 text-micro ${error ? "border-red-500 text-red-500" : "border-bezel-500 text-text-mid"}`}>
            {error ?? note}
          </p>
        )}
        <Body>
          <Section title="Snippets" count={q ? `${shown.length} of ${all.length}` : all.length}>
            {all.length === 0 ? (
              <EmptyState
                icon={<IconSnippet size={22} />}
                title="No snippets yet"
                action={<PrimaryButton onClick={() => setEditing({ id: "", name: "", command: "" })}>New snippet</PrimaryButton>}
              >
                Save the commands you type often, then paste or run them in any open terminal. They live in{" "}
                <span className="num text-text-hi">snippets.toml</span>, next to your hosts.
              </EmptyState>
            ) : shown.length === 0 ? (
              <p className="py-8 text-center text-small text-text-lo">No snippet matches “{query.trim()}”.</p>
            ) : (
              <CardGrid>
                {shown.map((s) => (
                  <ItemCard
                    key={s.id}
                    tile={<IconSnippet size={22} />}
                    tileColor="var(--chassis-700)"
                    title={s.name}
                    sub={<span className="num truncate">{s.command.split("\n")[0]}{s.command.includes("\n") ? " …" : ""}</span>}
                    selected={editing?.id === s.id}
                    onClick={() => setEditing(s)}
                    label={`Edit ${s.name}`}
                    actions={
                      <>
                        <CardAction label={`Paste ${s.name} into ${targetTab?.title ?? "a terminal"}`} onClick={() => void send(s, false)}>
                          <IconTerminal />
                        </CardAction>
                        <CardAction label={`Run ${s.name} in ${targetTab?.title ?? "a terminal"}`} onClick={() => void send(s, true)}>
                          <IconPlay />
                        </CardAction>
                      </>
                    }
                  />
                ))}
              </CardGrid>
            )}
          </Section>
        </Body>
      </Page>

      {editing && (
        <SnippetPanel
          key={editing.id || "new"}
          snippet={editing}
          taken={all.map((s) => s.id)}
          canSend={targetTab !== null}
          onClose={() => setEditing(null)}
          onSaved={(next, s) => {
            setAll(next);
            setEditing(s);
          }}
          onDeleted={(next) => {
            setAll(next);
            setEditing(null);
          }}
          onSend={(s, enter) => void send(s, enter)}
        />
      )}
    </div>
  );
}

function SnippetPanel({
  snippet,
  taken,
  canSend,
  onClose,
  onSaved,
  onDeleted,
  onSend,
}: {
  snippet: Snippet;
  taken: string[];
  canSend: boolean;
  onClose: () => void;
  onSaved: (all: Snippet[], s: Snippet) => void;
  onDeleted: (all: Snippet[]) => void;
  onSend: (s: Snippet, enter: boolean) => void;
}) {
  const [name, setName] = useState(snippet.name);
  const [command, setCommand] = useState(snippet.command);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isNew = snippet.id === "";
  const valid = name.trim() !== "" && command.trim() !== "";

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const s: Snippet = { id: isNew ? snippetId(name, taken) : snippet.id, name: name.trim(), command };
      onSaved(await snippetSave(s), s);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SidePanel
      title={isNew ? "New snippet" : snippet.name}
      onClose={onClose}
      error={error}
      footer={
        <>
          {!isNew && (
            <SecondaryButton disabled={!canSend} onClick={() => onSend({ ...snippet, command }, true)}>
              Run
            </SecondaryButton>
          )}
          <PrimaryButton disabled={!valid || busy} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </PrimaryButton>
        </>
      }
    >
      <PanelCard>
        <Labelled label="Name">
          <TextField value={name} onChange={setName} placeholder="Disk usage" autoFocus={isNew} />
        </Labelled>
        <Labelled label="Command" hint="Several lines are fine: they are pasted as one block.">
          <textarea
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            spellCheck={false}
            rows={8}
            placeholder="df -h"
            aria-label="Command"
            className="num min-h-[160px] resize-y rounded border-hairline border-field-500 bg-chassis-800 p-3 text-small text-text-hi placeholder:text-text-lo focus:border-accent-500 focus:outline-none"
          />
        </Labelled>
      </PanelCard>
      {!isNew && (
        <DeleteButton
          label="Delete snippet"
          onDelete={() => void snippetDelete(snippet.id).then(onDeleted).catch((e: unknown) => setError(String(e)))}
        />
      )}
    </SidePanel>
  );
}
