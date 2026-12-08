import { useEffect, useRef, useState } from "react";
import { KEY_KINDS, keyAuthorize, keyGenerate, keyImport, keyPublic, type KeyInfo, type KeyKind, type StoredHost } from "@/lib/workspace";
import { vaultSet } from "@/lib/vault";
import { copyText } from "@/lib/session";
import { openConnectionOf } from "@/lib/hostConnection";
import type { ConnectionInfo } from "@/lib/remote";
import { IconCopy, IconFile, IconServer } from "./icons";
import { Fact, Labelled, PanelCard, PrimaryButton, SidePanel, TextField } from "./PageKit";

/**
 * The Keychain's key panels.
 *
 *   NewKeyPanel  Generate or Import, as Termius offers them. The result is an
 *                ordinary key pair in ~/.ssh, so OpenSSH and git use it too.
 *   KeyPanel     one key: its facts, its public line to copy, and "install on
 *                a server" (ssh-copy-id over an open connection).
 *
 * Secrets only travel inward: a passphrase or pasted private key goes to the
 * native side, which writes the file. Nothing private comes back (§18.14).
 */

/** Mirrors `keygen::check_name`; the native side checks again. */
function nameProblem(name: string, taken: readonly string[]): string | null {
  if (!name) return "Give the key a file name.";
  if (name.length > 64) return "At most 64 characters.";
  if (/^[.-]/.test(name)) return "Cannot start with '.' or '-'.";
  if (!/^[A-Za-z0-9._@-]+$/.test(name)) return "Letters, digits and . _ - @ only.";
  if (name.endsWith(".pub")) return "Leave off .pub: the public key is written beside it.";
  if (["config", "known_hosts", "authorized_keys", "environment", "rc"].includes(name)) return `${name} is a file OpenSSH uses for something else.`;
  if (taken.includes(name)) return `~/.ssh/${name} already exists.`;
  return null;
}

function defaultName(kind: KeyKind, taken: readonly string[]): string {
  const base = kind === "ed25519" ? "id_ed25519" : kind.startsWith("ecdsa") ? "id_ecdsa" : "id_rsa";
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) if (!taken.includes(`${base}_${n}`)) return `${base}_${n}`;
}

/** What a dropped-in file name becomes as a key name. */
const nameFromFile = (f: string) => f.replace(/\.(pem|key|ppk)$/i, "").replace(/[^A-Za-z0-9._@-]/g, "_").replace(/^[.-]+/, "");

const passphraseRef = (name: string) => `key/${name}`;

export function NewKeyPanel({
  taken,
  unlocked,
  onClose,
  onCreated,
}: {
  taken: readonly string[];
  unlocked: boolean;
  onClose: () => void;
  /** `note` describes anything that only partly worked (the vault save). */
  onCreated: (k: KeyInfo, note: string | null) => void;
}) {
  const [mode, setMode] = useState<"generate" | "import">("generate");
  const [kind, setKind] = useState<KeyKind>("ed25519");
  const [name, setName] = useState(() => defaultName("ed25519", taken));
  const [nameEdited, setNameEdited] = useState(false);
  const [comment, setComment] = useState("");
  const [text, setText] = useState("");
  const [pass, setPass] = useState("");
  const [again, setAgain] = useState("");
  const [save, setSave] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);

  const pickKind = (k: KeyKind) => {
    setKind(k);
    if (!nameEdited) setName(defaultName(k, taken));
  };
  const editName = (v: string) => {
    setName(v);
    setNameEdited(true);
  };

  const problem = nameProblem(name.trim(), taken);
  // Generating with a passphrase needs it twice; say so only once the second
  // copy has been started.
  const unconfirmed = mode === "generate" && pass !== "" && again !== pass;
  const mismatch = unconfirmed && again !== "";
  const valid = !problem && !unconfirmed && (mode === "generate" || text.trim() !== "");
  const willSave = save && unlocked && pass !== "";

  const loadFile = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > 64 * 1024) return setError(`${f.name} is ${Math.round(f.size / 1024)} KB: too large to be a private key.`);
    setError(null);
    setText(await f.text());
    if (!nameEdited) {
      const n = nameFromFile(f.name);
      if (n) setName(n);
    }
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    const n = name.trim();
    try {
      const k =
        mode === "generate"
          ? await keyGenerate({ name: n, kind, comment: comment.trim(), passphrase: pass || null })
          : await keyImport({ name: n, text, passphrase: pass || null });
      let note: string | null = null;
      if (willSave) {
        try {
          await vaultSet(passphraseRef(n), pass);
        } catch (e) {
          note = `The key was created, but its passphrase was not saved in the vault: ${String(e)}`;
        }
      }
      setText("");
      setPass("");
      setAgain("");
      onCreated(k, note);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const slowRsa = mode === "generate" && kind.startsWith("rsa");

  return (
    <SidePanel
      title={mode === "generate" ? "New key" : "Import key"}
      onClose={onClose}
      error={error}
      footer={
        <PrimaryButton disabled={!valid || busy} onClick={() => void submit()}>
          {busy ? (mode === "generate" ? "Generating…" : "Importing…") : mode === "generate" ? "Generate" : "Import"}
        </PrimaryButton>
      }
    >
      <div role="tablist" aria-label="New key" className="grid grid-cols-2 gap-1 rounded bg-chassis-800 p-1">
        {(["generate", "import"] as const).map((m) => (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={mode === m}
            onClick={() => {
              setMode(m);
              setError(null);
              // An imported key is named after its file, not its type.
              if (!nameEdited) setName(m === "generate" ? defaultName(kind, taken) : "");
            }}
            className={`h-9 rounded text-small font-medium transition-colors duration-hover ${mode === m ? "bg-chassis-700 text-text-hi" : "text-text-mid hover:text-text-hi"}`}
          >
            {m === "generate" ? "Generate" : "Import"}
          </button>
        ))}
      </div>

      {mode === "generate" ? (
        <PanelCard title="Type">
          <div className="flex flex-col gap-1" role="radiogroup" aria-label="Key type">
            {KEY_KINDS.map((k) => (
              <button
                key={k.id}
                type="button"
                role="radio"
                aria-checked={kind === k.id}
                onClick={() => pickKind(k.id)}
                className={`flex flex-col items-start rounded border-hairline px-3 py-2 text-left transition-colors duration-hover ${kind === k.id ? "border-accent-500 bg-chassis-700" : "border-transparent hover:bg-chassis-700"}`}
              >
                <span className="text-small font-medium text-text-hi">{k.label}</span>
                {k.note && <span className="text-micro text-text-lo">{k.note}</span>}
              </button>
            ))}
          </div>
        </PanelCard>
      ) : (
        <PanelCard title="Private key">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            spellCheck={false}
            rows={7}
            placeholder={"-----BEGIN OPENSSH PRIVATE KEY-----\n…"}
            aria-label="Private key"
            className="num min-h-[140px] resize-y rounded border-hairline border-field-500 bg-chassis-900 p-3 text-micro text-text-hi placeholder:text-text-lo focus:border-accent-500 focus:outline-none"
          />
          <input ref={file} type="file" className="hidden" onChange={(e) => void loadFile(e.target.files?.[0]).finally(() => (e.target.value = ""))} />
          <button
            type="button"
            onClick={() => file.current?.click()}
            className="flex h-9 items-center justify-center gap-2 rounded border-hairline border-field-500 text-small text-text-hi hover:bg-chassis-700"
          >
            <IconFile size={14} /> Choose file…
          </button>
          <p className="text-micro text-text-lo">
            OpenSSH keys are kept as they are. PEM and PuTTY (.ppk) keys are converted to OpenSSH format so every tool can read them.
          </p>
        </PanelCard>
      )}

      <PanelCard title="Details">
        <Labelled label="File name" hint={problem ?? <>Saved as <span className="num">~/.ssh/{name.trim()}</span> and <span className="num">.pub</span>.</>}>
          <TextField
            value={name}
            onChange={editName}
            placeholder={mode === "generate" ? "id_ed25519" : "work_laptop"}
            mono
            invalid={problem !== null && name !== ""}
            label="Key file name"
          />
        </Labelled>
        {mode === "generate" && (
          <Labelled label="Comment" hint="Shown after the key in authorized_keys, so you can tell keys apart there.">
            <TextField value={comment} onChange={setComment} placeholder="you@laptop" />
          </Labelled>
        )}
      </PanelCard>

      <PanelCard title="Passphrase">
        <TextField
          type="password"
          value={pass}
          onChange={setPass}
          placeholder={mode === "generate" ? "Passphrase (optional)" : "Passphrase (if it has one)"}
          label="Passphrase"
        />
        {mode === "generate" && pass !== "" && (
          <TextField type="password" value={again} onChange={setAgain} placeholder="Repeat passphrase" invalid={mismatch} label="Repeat passphrase" />
        )}
        {mismatch && <p className="text-micro text-red-500">The passphrases differ.</p>}
        <p className="text-micro text-text-lo">
          {mode === "generate"
            ? "Encrypts the key file, so a copy of it is useless without the passphrase."
            : "Needed to read an encrypted PEM or PuTTY key. For an unencrypted key, the copy is encrypted with it."}
        </p>
        {pass !== "" && (
          <label className={`flex items-center gap-2 text-small ${unlocked ? "text-text-hi" : "text-text-lo"}`}>
            <input type="checkbox" checked={save && unlocked} disabled={!unlocked} onChange={(e) => setSave(e.target.checked)} className="accent-accent-500" />
            {unlocked ? (
              <>
                Save in the vault as <span className="num">vault:{passphraseRef(name.trim() || "name")}</span>
              </>
            ) : (
              "Unlock the vault to save the passphrase there"
            )}
          </label>
        )}
      </PanelCard>
      {slowRsa && <p className="text-micro text-text-lo">RSA keys take a few seconds to generate.</p>}
    </SidePanel>
  );
}

export function KeyPanel({
  k,
  usedBy,
  hosts,
  onClose,
  onEditHost,
  connectHost,
}: {
  k: KeyInfo;
  usedBy: StoredHost[];
  hosts: readonly StoredHost[];
  onClose: () => void;
  onEditHost: (h: StoredHost) => void;
  connectHost: (h: StoredHost) => Promise<ConnectionInfo | null>;
}) {
  const [pub, setPub] = useState<string | null>(null);
  const [pubError, setPubError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [target, setTarget] = useState<string>(hosts[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; host?: StoredHost } | null>(null);

  useEffect(() => {
    let live = true;
    setPub(null);
    setPubError(null);
    setResult(null);
    keyPublic(k.path)
      .then((p) => live && setPub(p))
      .catch((e: unknown) => live && setPubError(String(e)));
    return () => {
      live = false;
    };
  }, [k.path]);

  const copy = async () => {
    if (!pub) return;
    await copyText(pub, "clipboard");
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const host = hosts.find((h) => h.id === target) ?? null;
  const install = async () => {
    if (!host) return;
    setBusy(true);
    setResult(null);
    try {
      const c = (await openConnectionOf(host, hosts)) ?? (await connectHost(host));
      if (!c) return;
      const r = await keyAuthorize(c.key, k.path);
      setResult({
        ok: true,
        host,
        text: r === "added" ? `Added to ~/.ssh/authorized_keys on ${host.name}.` : `${host.name} already accepts this key.`,
      });
    } catch (e) {
      setResult({ ok: false, text: String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SidePanel title={k.name} onClose={onClose}>
      <PanelCard title="Key">
        <Fact label="Type">{k.algorithm}</Fact>
        <Fact label="Fingerprint">{k.fingerprint ?? "(no .pub file to read)"}</Fact>
        <Fact label="Comment">{k.comment || "—"}</Fact>
        <Fact label="Passphrase">{k.encrypted ? "yes" : "no"}</Fact>
        <Fact label="File">{k.path}</Fact>
      </PanelCard>

      <PanelCard title="Public key">
        {pub ? (
          <>
            <p className="num max-h-28 select-all overflow-auto break-all rounded bg-chassis-900 p-2 text-micro text-text-hi">{pub}</p>
            <button
              type="button"
              onClick={() => void copy()}
              className="flex h-9 items-center justify-center gap-2 rounded border-hairline border-field-500 text-small text-text-hi hover:bg-chassis-700"
            >
              <IconCopy size={14} /> {copied ? "Copied" : "Copy public key"}
            </button>
          </>
        ) : (
          <p className="text-small text-text-lo">{pubError ?? "Reading…"}</p>
        )}
      </PanelCard>

      <PanelCard title="Install on a server">
        {hosts.length === 0 ? (
          <p className="text-small text-text-lo">Add a host first, then install the key on it from here.</p>
        ) : (
          <>
            <div className="flex gap-2">
              <select
                value={target}
                onChange={(e) => {
                  setTarget(e.target.value);
                  setResult(null);
                }}
                aria-label="Server to install the key on"
                className="h-9 min-w-0 flex-1 rounded border-hairline border-field-500 bg-chassis-900 px-2 text-small text-text-hi focus:border-accent-500 focus:outline-none"
              >
                {hosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name} ({h.address})
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!host || !pub || busy}
                onClick={() => void install()}
                className="h-9 shrink-0 rounded bg-accent-500 px-3 text-small font-medium text-text-hi hover:brightness-110 disabled:cursor-not-allowed disabled:bg-rail-600 disabled:text-text-lo"
              >
                {busy ? "Installing…" : "Install"}
              </button>
            </div>
            <p className="text-micro text-text-lo">
              Like <span className="num">ssh-copy-id</span>: logs in the usual way, then adds the public key to the server’s
              <span className="num"> ~/.ssh/authorized_keys</span> unless it is already there.
            </p>
            {result && (
              <div className={`flex flex-col gap-2 text-small ${result.ok ? "text-text-hi" : "text-red-500"}`}>
                <p className="num break-words">{result.text}</p>
                {result.ok && result.host && !usedBy.includes(result.host) && (
                  <button type="button" onClick={() => result.host && onEditHost(result.host)} className="self-start text-small text-accent-500 hover:underline">
                    Log in to {result.host.name} with this key…
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </PanelCard>

      <PanelCard title="Used by">
        {usedBy.length === 0 ? (
          <p className="text-small text-text-lo">No saved host uses this key. Pick it in a host’s Login section.</p>
        ) : (
          usedBy.map((h) => (
            <button key={h.id} type="button" onClick={() => onEditHost(h)} className="flex h-9 items-center gap-2 rounded px-2 text-left text-small text-text-hi hover:bg-chassis-700">
              <IconServer size={14} />
              <span className="truncate">{h.name}</span>
              <span className="num ml-auto text-micro text-text-lo">{h.address}</span>
            </button>
          ))
        )}
      </PanelCard>
      <p className="text-micro text-text-lo">
        Keys live in <span className="num">~/.ssh</span> and are never copied into OpsPilot’s config, so the same key works in OpenSSH.
      </p>
    </SidePanel>
  );
}
