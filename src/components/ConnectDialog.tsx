import { useEffect, useState } from "react";
import {
  sshAgentStatus,
  sshConnect,
  type AgentInfo,
  type ConnectionInfo,
  type HostKeyPolicy,
} from "@/lib/remote";
import type { StoredHost } from "@/lib/workspace";
import {
  isVaultRef,
  makeRef,
  refId,
  suggestId,
  vaultList,
  vaultSet,
  vaultStatus,
  vaultUnlock,
  type VaultStatus,
} from "@/lib/vault";
import { Toggle } from "./controls";
import { VaultGate } from "./VaultGate";

/**
 * Connect to a host.
 *
 * Two things here are security decisions, not layout:
 *
 * 1. **The host-key policy is visible and defaults to accept-new**, matching
 *    OpenSSH's own default. It is a control the user can see rather than a
 *    hidden constant, because "strict" is the right choice for anyone who
 *    manages known_hosts deliberately.
 * 2. **A changed host key is reported in full, in red, and cannot be clicked
 *    past.** There is no "connect anyway" button. CLAUDE.md's host-key rule is
 *    that a rotation and a machine-in-the-middle are indistinguishable from
 *    here, so the app does not offer to guess.
 * 3. **A saved credential is sent as a reference, not a value.** When the host
 *    resolves to a `vault:` id, the password field is replaced by the reference
 *    and the plaintext never enters this component at all (CLAUDE.md 12.3).
 *
 * Layout: host, user and password up front; a key file, the agent, a jump
 * host, SFTP and a named identity are yes/no switches that open their fields.
 * The host-key policy stays a visible control (point 1), not a hidden one.
 */
export function ConnectDialog({
  onConnected,
  onCancel,
  prefill,
  defaultSftp,
  forPane,
}: {
  /** `passwordRef`: the vault reference the password came from or was just
   *  saved to, so a saved host can keep it and never ask again. */
  onConnected: (c: ConnectionInfo, alsoSftp: boolean, passwordRef?: string) => void;
  onCancel: () => void;
  /** A saved host, so connecting is one click plus whatever secret is needed. */
  prefill?: StoredHost;
  /** Pre-tick "open the file browser" when an SFTP chip was the entry point. */
  defaultSftp?: boolean;
  /** Connecting for an SFTP pane: no tab opens, so the terminal/SFTP choice is moot. */
  forPane?: boolean;
}) {
  const first = prefill?.identities[0];
  const [host, setHost] = useState(prefill?.address ?? "");
  const [port, setPort] = useState(prefill?.port ?? 22);
  const [jump, setJump] = useState(prefill?.jump_host ?? "");
  const [user, setUser] = useState(first?.user ?? "");
  const [identity, setIdentity] = useState(first?.name ?? "default");
  const [password, setPassword] = useState("");
  const [keyPath, setKeyPath] = useState(first?.key_path ?? "");
  const [openSftp, setOpenSftp] = useState(defaultSftp ?? false);
  const [passphrase, setPassphrase] = useState("");
  const [policy, setPolicy] = useState<HostKeyPolicy>("accept-new");
  // On unless the saved identity says otherwise, as with `ssh`.
  const [useAgent, setUseAgent] = useState(first?.use_agent ?? true);
  // Switches: each starts on if the saved host uses it. Off means not sent.
  const [keyOn, setKeyOn] = useState(Boolean(first?.key_path));
  const [jumpOn, setJumpOn] = useState(Boolean(prefill?.jump_host));
  const [identityOn, setIdentityOn] = useState((first?.name ?? "default") !== "default");
  const [agent, setAgent] = useState<AgentInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /* ---- Vault ------------------------------------------------------------- */

  // The saved host may already point at a vault record. If it does, that is
  // authoritative: the password field is replaced rather than shown empty,
  // because an empty field beside "using vault:prod/deploy" invites the user to
  // type something that would be ignored.
  const savedRef = isVaultRef(first?.password_ref) ? (first?.password_ref as string) : null;
  // The same rule for the key's passphrase, which is a different secret: it
  // unlocks a local file rather than authenticating to the server, and a host
  // can be configured with both.
  const savedPassphraseRef = isVaultRef(first?.passphrase_ref)
    ? (first?.passphrase_ref as string)
    : null;

  const [vault, setVault] = useState<VaultStatus | null>(null);
  const [vaultIds, setVaultIds] = useState<string[]>([]);
  const [secretRef, setSecretRef] = useState<string | null>(savedRef);
  const [passphraseRef, setPassphraseRef] = useState<string | null>(savedPassphraseRef);
  const [masterPw, setMasterPw] = useState("");
  // On by default: a typed password goes to the vault, and next time it is
  // filled in from there.
  const [remember, setRemember] = useState(true);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const s = await vaultStatus();
        if (!live) return;
        setVault(s);
        if (s.unlocked) {
          const ids = await vaultList();
          if (!live) return;
          setVaultIds(ids);
          // A password remembered earlier for this user@host (a quick connect,
          // say) fills itself in.
          const id = suggestId(first?.user ?? "", prefill?.address ?? "");
          if (!savedRef && first?.user && prefill?.address && ids.includes(id)) setSecretRef(makeRef(id));
        }
      } catch {
        // Having no vault is a normal state, not an error worth showing here.
      }
    })();
    return () => {
      live = false;
    };
    // Once, on open: the prefill is fixed for the dialog's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // What the agent holds, so "use SSH agent" says whether it can do anything.
  useEffect(() => {
    let live = true;
    sshAgentStatus()
      .then((a) => live && setAgent(a))
      .catch(() => live && setAgent(null));
    return () => {
      live = false;
    };
  }, []);

  const needsUnlock = Boolean(secretRef ?? passphraseRef) && vault?.unlocked === false;

  async function unlockNow() {
    setError(null);
    try {
      const s = await vaultUnlock(masterPw);
      setMasterPw("");
      setVault(s);
      setVaultIds(await vaultList());
    } catch (e) {
      setError(String(e));
    }
  }

  const hostKeyChanged = error?.includes("HAS CHANGED") ?? false;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      // Save BEFORE connecting. Saving afterwards would lose the credential
      // whenever the connect throws for an unrelated reason — the exact moment
      // the user most wants not to retype it.
      let passwordRef: string | undefined;
      if (secretRef) {
        passwordRef = secretRef;
      } else if (remember && password) {
        if (!vault?.unlocked) {
          setError("Unlock or create the vault above to remember this password, or switch Remember off.");
          return;
        }
        const id = suggestId(user.trim(), host.trim());
        await vaultSet(id, password);
        passwordRef = makeRef(id);
      }

      const info = await sshConnect({
        host: host.trim(),
        port,
        user: user.trim(),
        identity: identity.trim() || "default",
        auth: {
          // A reference wins; sending the typed value too would leave it in the
          // IPC payload for no purpose.
          password: passwordRef ? "" : password,
          keyPath: keyOn ? keyPath.trim() : "",
          passphrase: keyOn && !passphraseRef ? passphrase : "",
          ...(passwordRef ? { passwordRef } : {}),
          ...(keyOn && passphraseRef ? { passphraseRef } : {}),
          useAgent,
        },
        hostKeyPolicy: policy,
        jump: jumpOn ? jump : "",
      });
      // Clear the secrets from component state the moment they are no longer
      // needed. Not a substitute for §12.3's zeroized broker, but it shortens
      // the window in which they sit in the webview's heap.
      setPassword("");
      setPassphrase("");
      onConnected(info, openSftp, passwordRef);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-overlay className="absolute inset-0 z-50 flex items-center justify-center bg-chassis-900/80 p-6">
      <form onSubmit={submit} className="flex max-h-full w-[440px] flex-col overflow-hidden rounded border-hairline border-bezel-500 bg-chassis-900 shadow-lg">
        <header className="flex h-14 shrink-0 items-center gap-2 bg-chassis-800 px-4">
          <h2 className="text-large font-semibold text-text-hi">Connect</h2>
          {prefill?.name && <span className="num min-w-0 truncate text-small text-text-lo">{prefill.name}</span>}
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
          <section className="flex flex-col gap-3 rounded bg-chassis-800 p-4">
            <div className="flex gap-2">
              <Input value={host} onChange={setHost} placeholder="IP or hostname" autoFocus required />
              <input
                value={String(port)}
                onChange={(e) => setPort(Number(e.target.value.replace(/\D/g, "")) || 0)}
                aria-label="Port"
                className="h-11 w-[76px] rounded border-hairline border-field-500 bg-chassis-800 px-3 text-base text-text-hi focus:border-accent-500 focus:outline-none"
              />
            </div>
            <Input value={user} onChange={setUser} placeholder="Username" required />
            {secretRef ? (
              <RefRow label="Password" value={secretRef} onType={() => setSecretRef(null)} />
            ) : (
              <Input value={password} onChange={setPassword} placeholder="Password (leave empty to use a key or the agent)" password />
            )}
            {/* Vault affordances, shown only when they can actually do something. */}
            {!secretRef && vault?.unlocked && vaultIds.length > 0 && (
              <select
                value=""
                onChange={(e) => e.target.value && setSecretRef(e.target.value)}
                aria-label="Use a stored secret"
                className="h-9 rounded border-hairline border-bezel-500 bg-chassis-900 px-2 text-small text-text-mid focus:border-accent-500 focus:outline-none"
              >
                <option value="">Or use a password from the vault…</option>
                {vaultIds.map((id) => (
                  <option key={id} value={makeRef(id)}>
                    {id}
                  </option>
                ))}
              </select>
            )}
          </section>

          {needsUnlock && (
            <div className="rounded border-hairline border-accent-500 p-3">
              <p className="mb-2 text-micro text-text-mid">
                This host uses <span className="num text-accent-500">{refId(secretRef ?? passphraseRef ?? "")}</span> from the vault. Unlock it to connect.
              </p>
              <div className="flex gap-2">
                <input
                  type="password"
                  value={masterPw}
                  autoComplete="off"
                  placeholder="Master password"
                  onChange={(e) => setMasterPw(e.target.value)}
                  onKeyDown={(e) => {
                    // This input lives inside the connect form; Enter must unlock,
                    // not submit a connect that is guaranteed to fail.
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void unlockNow();
                    }
                  }}
                  className="num h-9 flex-1 rounded border-hairline border-bezel-500 bg-chassis-900 px-3 text-small text-text-hi focus:border-accent-500 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={!masterPw}
                  onClick={() => void unlockNow()}
                  className="h-9 rounded bg-accent-500 px-4 text-small font-medium text-text-hi disabled:opacity-40"
                >
                  Unlock
                </button>
              </div>
            </div>
          )}

          <section className="flex flex-col gap-3 rounded bg-chassis-800 p-4">
            {!secretRef && password.length > 0 && (
              <Toggle label="Remember password" hint="Kept encrypted in the vault; filled in next time" on={remember} onChange={setRemember}>
                <VaultGate
                  status={vault}
                  onReady={(st) => {
                    setVault(st);
                    void vaultList().then(setVaultIds).catch(() => undefined);
                  }}
                />
              </Toggle>
            )}
            <Toggle label="Use SSH agent keys" hint={<span className={agentReady(agent) ? "" : "text-warn-500"}>{agentSummary(agent).replace(/^· /, "") || "Keys loaded with ssh-add"}</span>} on={useAgent} onChange={setUseAgent} />
            <Toggle label="Use a key file" on={keyOn} onChange={setKeyOn}>
              <Input value={keyPath} onChange={setKeyPath} placeholder="~/.ssh/id_ed25519" />
              {passphraseRef ? (
                <RefRow label="Passphrase" value={passphraseRef} onType={() => setPassphraseRef(null)} />
              ) : (
                <Input value={passphrase} onChange={setPassphrase} placeholder="Key passphrase (if it has one)" password />
              )}
            </Toggle>
            <Toggle label="Connect through a jump host" on={jumpOn} onChange={setJumpOn}>
              <Input value={jump} onChange={setJump} placeholder="user@bastion:22" />
            </Toggle>
            {!forPane && <Toggle label="Open the file browser (SFTP)" hint="Instead of a terminal" on={openSftp} onChange={setOpenSftp} />}
            <Toggle label="Use a named identity" hint="Its own connection and credentials on this host" on={identityOn} onChange={setIdentityOn}>
              <Input value={identity} onChange={setIdentity} placeholder="deploy" />
            </Toggle>
            <div className="flex items-center gap-3 border-t-hairline border-bezel-500 pt-2">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-small text-text-hi">Host key check</span>
                <span className="text-micro text-text-lo">A changed key is always refused</span>
              </span>
              <select
                value={policy}
                onChange={(e) => setPolicy(e.target.value as HostKeyPolicy)}
                aria-label="Host key check"
                className="h-8 rounded border-hairline border-bezel-500 bg-chassis-900 px-2 text-micro text-text-hi focus:border-accent-500 focus:outline-none"
              >
                <option value="accept-new">Accept new</option>
                <option value="strict">Strict</option>
                <option value="verify-only">Verify only</option>
              </select>
            </div>
          </section>

          {error && (
            <div className={`rounded border-hairline p-3 text-micro ${hostKeyChanged ? "border-red-500 text-red-500" : "border-bezel-500 text-text-mid"}`}>
              {hostKeyChanged && <p className="mb-1 font-condensed uppercase text-eyebrow">host key verification failed</p>}
              {error}
            </div>
          )}
        </div>

        <footer className="flex shrink-0 gap-2 border-t-hairline border-bezel-500 p-4">
          <button type="button" onClick={onCancel} className="h-11 flex-1 rounded bg-chassis-700 text-base font-medium text-text-hi transition-colors duration-hover hover:bg-field-500">
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || !host.trim() || !user.trim() || needsUnlock}
            className="h-11 flex-1 rounded bg-accent-500 text-base font-medium text-text-hi transition-colors duration-hover hover:brightness-110 disabled:cursor-not-allowed disabled:bg-chassis-700 disabled:text-text-lo"
          >
            {busy ? "Connecting…" : openSftp && !forPane ? "Open files" : "Connect"}
          </button>
        </footer>
      </form>
    </div>
  );
}

/** A secret held as a vault reference: shown by id, never by value. */
function RefRow({ label, value, onType }: { label: string; value: string; onType: () => void }) {
  return (
    <div className="flex h-9 items-center gap-2 rounded border-hairline border-dashed border-bezel-500 px-3">
      <span className="text-micro text-text-lo">{label} from vault</span>
      <span className="num min-w-0 flex-1 truncate text-small text-accent-500">{refId(value)}</span>
      <button type="button" onClick={onType} className="shrink-0 text-micro text-text-lo hover:text-text-hi">
        type instead
      </button>
    </div>
  );
}

function agentReady(a: AgentInfo | null): boolean {
  return a !== null && a.available && a.keys.length > 0;
}

/** One short phrase. The full key list is the row's tooltip. */
function agentSummary(a: AgentInfo | null): string {
  if (a === null) return "";
  if (!a.available) return "· no agent running";
  if (a.keys.length === 0) return "· agent holds no keys (ssh-add)";
  return `· ${a.keys.length} key${a.keys.length === 1 ? "" : "s"}`;
}

function Input({
  value,
  onChange,
  placeholder,
  password,
  autoFocus,
  required,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  password?: boolean;
  autoFocus?: boolean;
  required?: boolean;
}) {
  return (
    <input
      type={password ? "password" : "text"}
      value={value}
      required={required}
      autoFocus={autoFocus}
      spellCheck={false}
      // Never offer to remember a credential: the browser password manager is
      // not where an ops tool's secrets belong.
      autoComplete="off"
      onChange={(e) => onChange(e.target.value)}
      {...(placeholder ? { placeholder } : {})}
      aria-label={placeholder}
      className="num h-11 w-full min-w-0 rounded border-hairline border-field-500 bg-chassis-800 px-3 text-base
                 text-text-hi placeholder:text-text-lo focus:border-accent-500 focus:outline-none"
    />
  );
}
