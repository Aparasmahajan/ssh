import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { IS_DESKTOP } from "@/lib/runtime";

/**
 * A server's sign-in questions (SSH keyboard-interactive): a one-time code, a
 * Duo push choice, a password the server asks for its own way. Rust asks
 * (`crates/app/src/auth_prompt.rs`) while a connect waits; this answers.
 *
 * The question text comes from the server and is untrusted: a hostile server
 * can ask for anything, the vault's master password included. So the dialog
 * leads with who is asking, which comes from the connection, not from the
 * server, and the text is shown as plain text.
 */

interface Question {
  text: string;
  echo: boolean;
}

interface Round {
  id: number;
  host: string;
  port: number;
  user: string;
  name: string;
  instructions: string;
  prompts: Question[];
}

const answer = (id: number, answers: string[] | null) =>
  invoke("ssh_auth_answer", { id, answers }).catch(() => undefined);

export function AuthPrompt() {
  // Normally one at a time; a queue in case two connects ask at once.
  const [queue, setQueue] = useState<Round[]>([]);

  useEffect(() => {
    if (!IS_DESKTOP) return;
    const offs: (() => void)[] = [];
    let cancelled = false;
    const keep = (p: Promise<() => void>) =>
      p
        .then((f) => (cancelled ? f() : offs.push(f)))
        .catch(() => undefined);
    keep(listen<Round>("ssh-auth-prompt", (e) => setQueue((q) => [...q, e.payload])));
    // Rust stopped waiting (timeout, connect abandoned): close it.
    keep(listen<number>("ssh-auth-prompt-done", (e) => setQueue((q) => q.filter((r) => r.id !== e.payload))));
    return () => {
      cancelled = true;
      offs.forEach((f) => f());
    };
  }, []);

  const round = queue[0];
  if (!round) return null;
  const done = () => setQueue((q) => q.filter((r) => r.id !== round.id));
  return <Dialog key={round.id} round={round} onDone={done} />;
}

function Dialog({ round, onDone }: { round: Round; onDone: () => void }) {
  const [values, setValues] = useState<string[]>(() => round.prompts.map(() => ""));
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);

  const submit = () => {
    void answer(round.id, values);
    setValues(values.map(() => ""));
    onDone();
  };
  const cancel = () => {
    void answer(round.id, null);
    onDone();
  };

  const who = `${round.user}@${round.host}${round.port === 22 ? "" : `:${round.port}`}`;

  return (
    <div
      data-overlay
      className="absolute inset-0 z-[60] flex items-center justify-center bg-chassis-900/80 p-6"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          cancel();
        }
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        aria-label="Server sign-in question"
        className="flex w-[420px] flex-col gap-3 rounded border-hairline border-bezel-500 bg-chassis-900 p-4 shadow-lg"
      >
        <header className="flex flex-col gap-1">
          <h2 className="text-large font-semibold text-text-hi">Sign-in question</h2>
          <p className="text-small text-text-mid">
            <span className="num text-text-hi">{who}</span> asks:
          </p>
        </header>

        {round.name && <p className="text-small font-medium text-text-hi">{round.name}</p>}
        {round.instructions && (
          <p className="max-h-40 overflow-auto whitespace-pre-wrap text-micro text-text-mid">{round.instructions}</p>
        )}

        {round.prompts.map((q, i) => (
          <label key={i} className="flex flex-col gap-1">
            <span className="whitespace-pre-wrap text-small text-text-mid">{q.text.trim() || "Answer"}</span>
            <input
              ref={i === 0 ? first : undefined}
              type={q.echo ? "text" : "password"}
              value={values[i] ?? ""}
              autoComplete={q.echo ? "off" : "one-time-code"}
              spellCheck={false}
              onChange={(e) => setValues((v) => v.map((x, j) => (j === i ? e.target.value : x)))}
              className="num h-9 rounded border-hairline border-field-500 bg-chassis-800 px-3 text-small text-text-hi focus:border-accent-500 focus:outline-none"
            />
          </label>
        ))}

        <p className="text-micro text-text-lo">
          Asked by the server, not by OpsPilot. Only answer if you expect this server to ask it.
        </p>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={cancel}
            className="h-9 rounded border-hairline border-bezel-500 px-4 text-small text-text-mid hover:text-text-hi"
          >
            Cancel
          </button>
          <button type="submit" className="h-9 rounded bg-accent-500 px-4 text-small font-medium text-text-hi">
            Continue
          </button>
        </div>
      </form>
    </div>
  );
}
