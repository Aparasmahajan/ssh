import { useEffect, useRef, useState, type ReactNode } from "react";
import { keysList, type KeyInfo, type StoredForward, type StoredHost, type StoredIdentity } from "@/lib/workspace";
import type { Environment } from "@/types";
import { makeRef, refId, suggestId, vaultList, vaultSet, vaultStatus, type VaultStatus } from "@/lib/vault";
import { VaultGate } from "./VaultGate";
import { ENV_COLOR } from "./HostsPage";
import { IconPanelClose, IconPlus, IconTrash } from "./icons";
import { Switch, Toggle } from "./controls";

const ENVIRONMENTS: Environment[] = ["prod", "stage", "dev", "test", "customer"];

/**
 * Add or edit a saved host, as a panel beside the host cards.
 *
 * Only what every host needs is shown: address, a label, the environment,
 * and how to log in. Everything else (jump host, port forwards, more
 * identities, agent and read-only behaviour, an OS label) is a yes/no switch
 * that opens its fields when turned on, so a simple host stays a short form.
 *
 * Everything here is written to `workspaces/*.toml`, which is human-readable
 * and hand-editable (§12.2). Nothing typed here is a secret: identities carry
 * a key path or a vault reference, never a password. The secret picker lists
 * vault record ids only; no command can return a value (§12.3).
 */
export function HostEditor({
  host,
  onSave,
  onSaveAndConnect,
  onCancel,
  onDelete,
}: {
  host: StoredHost;
  onSave: (h: StoredHost) => void;
  onSaveAndConnect: (h: StoredHost) => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const [draft, setDraft] = useState<StoredHost>(() => withIdentity(host));
  const [keys, setKeys] = useState<KeyInfo[]>([]);
  // Vault record ids, for the secret picker. Empty and locked is the normal
  // first-run state, so this must never block the panel from opening.
  const [vaultIds, setVaultIds] = useState<string[]>([]);
  const [vault, setVault] = useState<VaultStatus | null>(null);
  const vaultUnlocked = vault?.unlocked ?? false;
  // A password typed for the main login: saved to the vault on Save, and the
  // host keeps only the reference. Never written to the TOML.
  const [password, setPassword] = useState("");
  const [changingPw, setChangingPw] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Switches whose fields are open. Each starts on if the host already uses it.
  const [jumpOn, setJumpOn] = useState(Boolean(host.jump_host));
  const [osOn, setOsOn] = useState(Boolean(host.os));
  const [forwardsOn, setForwardsOn] = useState(host.forwards.length > 0);
  const [moreIdsOn, setMoreIdsOn] = useState(host.identities.length > 1);
  const first = useRef<HTMLInputElement>(null);

  // A different host opened in the same panel: start over from it.
  useEffect(() => {
    setDraft(withIdentity(host));
    setJumpOn(Boolean(host.jump_host));
    setOsOn(Boolean(host.os));
    setForwardsOn(host.forwards.length > 0);
    setMoreIdsOn(host.identities.length > 1);
    setPassword("");
    setChangingPw(false);
    setSaveError(null);
    first.current?.focus();
  }, [host]);

  /** The vault just opened (created or unlocked in the panel). */
  const vaultReady = (st: VaultStatus) => {
    setVault(st);
    void vaultList().then(setVaultIds).catch(() => undefined);
  };

  /** Save, putting a typed password into the vault first. */
  const commit = async (then: (h: StoredHost) => void) => {
    setSaveError(null);
    const out = finished();
    if (password) {
      if (!vaultUnlocked) {
        setSaveError("Unlock or create the vault above to save the password.");
        return;
      }
      setSaving(true);
      try {
        const first0 = out.identities[0];
        const id = suggestId(first0?.user || "user", out.address);
        await vaultSet(id, password);
        if (first0) out.identities[0] = { ...first0, password_ref: makeRef(id) };
        setPassword("");
      } catch (e) {
        setSaveError(String(e));
        return;
      } finally {
        setSaving(false);
      }
    }
    then(out);
  };

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const st = await vaultStatus();
        if (!live) return;
        setVault(st);
        if (st.unlocked) setVaultIds(await vaultList());
      } catch {
        // No desktop shell, or no vault. Neither is an error here.
      }
    })();
    void keysList().then((k) => live && setKeys(k)).catch(() => live && setKeys([]));
    return () => {
      live = false;
    };
  }, []);

  const patch = (p: Partial<StoredHost>) => setDraft((d) => ({ ...d, ...p }));
  const patchIdentity = (i: number, p: Partial<StoredIdentity>) =>
    setDraft((d) => ({ ...d, identities: d.identities.map((idn, n) => (n === i ? { ...idn, ...p } : idn)) }));
  const patchForward = (i: number, p: Partial<StoredForward>) =>
    setDraft((d) => ({ ...d, forwards: d.forwards.map((f, n) => (n === i ? { ...f, ...p } : f)) }));

  const addIdentity = () =>
    setDraft((d) => ({ ...d, identities: [...d.identities, newIdentity(d.identities.length)] }));
  const addForward = () =>
    setDraft((d) => ({
      ...d,
      forwards: [
        ...d.forwards,
        {
          id: `f-${Date.now().toString(36)}-${d.forwards.length}`,
          name: `forward-${d.forwards.length + 1}`,
          kind: "local",
          // Loopback, never 0.0.0.0 — the other default exposes a tunnel into
          // production to the whole local network.
          bind_address: "127.0.0.1",
          bind_port: 0,
          target_host: "",
          target_port: 0,
          auto_start: false,
        },
      ],
    }));

  const main = draft.identities[0] ?? newIdentity(0);
  const portOk = Number.isInteger(draft.port) && draft.port >= 1 && draft.port <= 65535;
  const valid = draft.address.trim() !== "" && portOk;

  /** What gets saved: a switch that is off means "not used", whatever was typed. */
  const finished = (): StoredHost => ({
    ...draft,
    name: draft.name.trim() || draft.address.trim(),
    address: draft.address.trim(),
    jump_host: jumpOn ? draft.jump_host?.trim() || null : null,
    os: osOn ? draft.os.trim() : "",
    forwards: forwardsOn ? draft.forwards : [],
    identities: moreIdsOn ? draft.identities : draft.identities.slice(0, 1),
  });

  const keyEncrypted = (path: string | null | undefined) => Boolean(path) && (keys.find((k) => k.path === path)?.encrypted ?? true);

  return (
    <aside
      aria-label={host.name ? `Edit ${host.name}` : "New host"}
      className="flex w-[400px] shrink-0 flex-col border-l-hairline border-chrome-950 bg-chassis-900"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <header className="flex h-14 shrink-0 items-center gap-2 bg-chassis-800 px-4">
        <h2 className="text-large font-semibold text-text-hi">{onDelete ? "Edit host" : "New host"}</h2>
        <button
          type="button"
          onClick={onCancel}
          aria-label="Close panel (Esc)"
          title="Close (Esc)"
          className="ml-auto flex h-8 w-8 items-center justify-center rounded text-text-lo transition-colors duration-hover hover:bg-chassis-800 hover:text-text-hi"
        >
          <IconPanelClose />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
        <Card title="Address">
          <div className="flex gap-2">
            <Input inputRef={first} value={draft.address} onChange={(v) => patch({ address: v })} placeholder="IP or hostname" big />
            <Input
              value={String(draft.port)}
              onChange={(v) => patch({ port: Number(v.replace(/\D/g, "")) || 0 })}
              placeholder="22"
              width="w-[76px]"
              label="Port"
              invalid={!portOk}
              big
            />
          </div>
        </Card>

        <Card title="General">
          <Input value={draft.name} onChange={(v) => patch({ name: v })} placeholder="Label (defaults to the address)" />
          <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Environment">
            {ENVIRONMENTS.map((e) => {
              const on = draft.environment === e;
              return (
                <button
                  key={e}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => patch({ environment: e })}
                  className={`flex h-7 items-center gap-[6px] rounded border-hairline px-3 text-micro capitalize transition-colors duration-hover
                    ${on ? "border-text-mid bg-chassis-700 text-text-hi" : "border-bezel-500 text-text-mid hover:bg-chassis-800"}`}
                >
                  <span className="h-2 w-2 rounded-full" style={{ background: ENV_COLOR[e] }} aria-hidden />
                  {e}
                </button>
              );
            })}
          </div>
          <Input
            value={draft.tags.join(", ")}
            onChange={(v) => patch({ tags: v.split(",").map((t) => t.trim()).filter(Boolean) })}
            placeholder="Tags, comma separated"
          />
        </Card>

        <Card title="Login">
          <Input value={main.user} onChange={(v) => patchIdentity(0, { user: v })} placeholder="Username" />
          <KeySelect keys={keys} value={main.key_path ?? null} onChange={(v) => patchIdentity(0, { key_path: v })} />
          {main.password_ref && !changingPw ? (
            <div className="flex h-11 items-center gap-2 rounded border-hairline border-field-500 px-3">
              <span className="min-w-0 flex-1 truncate text-small text-text-mid">Password saved in the vault</span>
              <button type="button" onClick={() => setChangingPw(true)} className="text-small text-accent-500 hover:underline">
                Change
              </button>
              <button type="button" onClick={() => patchIdentity(0, { password_ref: null })} className="text-small text-text-lo hover:text-red-500">
                Remove
              </button>
            </div>
          ) : (
            <>
              <input
                type="password"
                value={password}
                autoComplete="off"
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Password (kept encrypted in the vault)"
                aria-label="Password"
                className="h-11 w-full min-w-0 rounded border-hairline border-field-500 bg-chassis-800 px-3 text-base text-text-hi placeholder:text-text-lo transition-colors duration-hover focus:border-accent-500 focus:outline-none"
              />
              {password && <VaultGate status={vault} onReady={vaultReady} />}
              {!password && vaultUnlocked && vaultIds.length > 0 && (
                <SecretPicker label="Or a saved password" value={main.password_ref ?? null} onChange={(v) => patchIdentity(0, { password_ref: v })} unlocked={vaultUnlocked} ids={vaultIds} />
              )}
            </>
          )}
          {keyEncrypted(main.key_path) && (
            <SecretPicker label="Key passphrase" value={main.passphrase_ref ?? null} onChange={(v) => patchIdentity(0, { passphrase_ref: v })} unlocked={vaultUnlocked} ids={vaultIds} />
          )}
        </Card>

        <Card title="Options">
          <Toggle label="Use SSH agent keys" hint="Tried after the key above, before a password" on={main.use_agent ?? true} onChange={(v) => patchIdentity(0, { use_agent: v })} />
          <Toggle label="Read-only SFTP" hint="Upload, rename and delete are disabled" on={main.read_only ?? false} onChange={(v) => patchIdentity(0, { read_only: v })} />
          <Toggle label="Connect through a jump host" on={jumpOn} onChange={setJumpOn}>
            <Input value={draft.jump_host ?? ""} onChange={(v) => patch({ jump_host: v })} placeholder="user@bastion:22" />
          </Toggle>
          <Toggle
            label="Port forwarding"
            hint={
              draft.forwards.length === 0
                ? undefined
                : forwardsOn
                  ? `${draft.forwards.length} forward${draft.forwards.length === 1 ? "" : "s"}`
                  : `Off: ${draft.forwards.length} saved forward${draft.forwards.length === 1 ? "" : "s"} will be removed on save`
            }
            on={forwardsOn}
            onChange={setForwardsOn}
          >
            {draft.forwards.map((f, i) => (
              <ForwardRow
                key={f.id}
                f={f}
                onChange={(p) => patchForward(i, p)}
                onRemove={() => setDraft((d) => ({ ...d, forwards: d.forwards.filter((_, n) => n !== i) }))}
              />
            ))}
            <AddButton onClick={addForward}>Add forward</AddButton>
          </Toggle>
          <Toggle
            label="More identities"
            hint={
              draft.identities.length < 2
                ? "Other users or keys on this host"
                : moreIdsOn
                  ? `${draft.identities.length - 1} more`
                  : `Off: ${draft.identities.length - 1} more identit${draft.identities.length === 2 ? "y" : "ies"} will be removed on save`
            }
            on={moreIdsOn}
            onChange={(v) => {
              setMoreIdsOn(v);
              if (v && draft.identities.length < 2) addIdentity();
            }}
          >
            {draft.identities.slice(1).map((idn, k) => {
              const i = k + 1;
              return (
                <div key={idn.id} className="flex flex-col gap-2 rounded border-hairline border-bezel-500 p-2">
                  <div className="flex gap-2">
                    <Input value={idn.name} onChange={(v) => patchIdentity(i, { name: v })} placeholder="Name" />
                    <Input value={idn.user} onChange={(v) => patchIdentity(i, { user: v })} placeholder="Username" />
                    <RemoveButton label={`Remove identity ${idn.name}`} onClick={() => setDraft((d) => ({ ...d, identities: d.identities.filter((_, n) => n !== i) }))} />
                  </div>
                  <KeySelect keys={keys} value={idn.key_path ?? null} onChange={(v) => patchIdentity(i, { key_path: v })} />
                  <SecretPicker label="Password" value={idn.password_ref ?? null} onChange={(v) => patchIdentity(i, { password_ref: v })} unlocked={vaultUnlocked} ids={vaultIds} />
                  {keyEncrypted(idn.key_path) && (
                    <SecretPicker label="Key passphrase" value={idn.passphrase_ref ?? null} onChange={(v) => patchIdentity(i, { passphrase_ref: v })} unlocked={vaultUnlocked} ids={vaultIds} />
                  )}
                  <Check label="Use SSH agent keys" on={idn.use_agent ?? true} onChange={(v) => patchIdentity(i, { use_agent: v })} />
                  <Check label="Read-only SFTP" on={idn.read_only ?? false} onChange={(v) => patchIdentity(i, { read_only: v })} />
                </div>
              );
            })}
            <AddButton onClick={addIdentity}>Add identity</AddButton>
          </Toggle>
          <Toggle label="Operating system label" on={osOn} onChange={setOsOn}>
            <Input value={draft.os} onChange={(v) => patch({ os: v })} placeholder="ubuntu 22.04" />
          </Toggle>
        </Card>

        {onDelete && <DeleteButton onDelete={onDelete} />}
      </div>

      {saveError && <p className="shrink-0 px-4 pt-3 text-small text-red-500">{saveError}</p>}
      <footer className="flex shrink-0 gap-2 border-t-hairline border-bezel-500 p-4">
        <button
          type="button"
          disabled={!valid || saving}
          onClick={() => void commit(onSave)}
          className="h-11 flex-1 rounded bg-chassis-700 text-base font-medium text-text-hi transition-colors duration-hover hover:bg-field-500 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Save
        </button>
        <button
          type="button"
          disabled={!valid || saving}
          onClick={() => void commit(onSaveAndConnect)}
          className="h-11 flex-1 rounded bg-accent-500 text-base font-medium text-text-hi transition-colors duration-hover hover:brightness-110 disabled:cursor-not-allowed disabled:bg-rail-600 disabled:text-text-lo"
        >
          Save &amp; connect
        </button>
      </footer>
    </aside>
  );
}

/* ---- model helpers --------------------------------------------------------- */

function newIdentity(n: number): StoredIdentity {
  return {
    id: `i-${Date.now().toString(36)}-${n}`,
    name: n === 0 ? "default" : `identity-${n + 1}`,
    user: "",
    key_path: null,
    password_ref: null,
    passphrase_ref: null,
    read_only: false,
  };
}

/** The login card edits the first identity, so there must be one. */
function withIdentity(h: StoredHost): StoredHost {
  return h.identities.length > 0 ? h : { ...h, identities: [newIdentity(0)] };
}

/* ---- pieces ---------------------------------------------------------------- */

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 rounded bg-chassis-800 p-4">
      <h3 className="text-base font-semibold text-text-hi">{title}</h3>
      {children}
    </section>
  );
}

function Input({
  value,
  onChange,
  placeholder,
  big,
  width,
  label,
  invalid,
  inputRef,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  big?: boolean;
  width?: string;
  label?: string;
  invalid?: boolean;
  inputRef?: React.Ref<HTMLInputElement>;
}) {
  return (
    <input
      ref={inputRef}
      value={value}
      spellCheck={false}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      aria-label={label ?? placeholder}
      aria-invalid={invalid}
      // w-full, not flex-1: in a column card flex-1 sets the height basis to
      // 0 and squashes the field; in a row, w-full still shares the width.
      className={`${width ?? "w-full min-w-0"} rounded border-hairline bg-chassis-800 px-3 text-base text-text-hi placeholder:text-text-lo transition-colors duration-hover focus:border-accent-500 focus:outline-none
        ${big ? "h-12" : "h-11"} ${invalid ? "border-red-500" : "border-field-500"}`}
    />
  );
}

function Check({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center justify-between gap-2 text-micro text-text-mid">
      {label}
      <Switch on={on} onChange={onChange} label={label} />
    </label>
  );
}

function KeySelect({ keys, value, onChange }: { keys: KeyInfo[]; value: string | null; onChange: (v: string | null) => void }) {
  return (
    <select
      value={value ?? ""}
      onChange={(e) => onChange(e.target.value || null)}
      aria-label="SSH key"
      className="num h-11 rounded border-hairline border-field-500 bg-chassis-800 px-2 text-base text-text-hi focus:border-accent-500 focus:outline-none"
    >
      <option value="">No key file (agent, then password)</option>
      {keys.map((k) => (
        <option key={k.path} value={k.path}>
          {k.name} · {k.algorithm}
          {k.encrypted ? " · encrypted" : ""}
          {k.comment ? ` · ${k.comment}` : ""}
        </option>
      ))}
    </select>
  );
}

/**
 * Attach a vault record by **id only**: no command returns a secret (§12.3).
 * A locked vault still shows the current reference: hiding it would read as
 * "no secret attached", the opposite of the truth.
 */
function SecretPicker({ label, value, onChange, unlocked, ids }: { label: string; value: string | null; onChange: (v: string | null) => void; unlocked: boolean; ids: string[] }) {
  if (!unlocked) {
    return (
      <p className="flex h-11 items-center rounded border-hairline border-dashed border-field-500 px-3 text-small text-text-lo">
        {value ? (
          <>
            {label}: <span className="num mx-1 text-accent-500">{refId(value)}</span> (unlock the vault to change)
          </>
        ) : (
          `${label}: asked when you connect`
        )}
      </p>
    );
  }
  return (
    <select
      value={value ?? ""}
      onChange={(e) => onChange(e.target.value || null)}
      aria-label={label}
      className="num h-11 rounded border-hairline border-field-500 bg-chassis-800 px-2 text-base text-text-hi focus:border-accent-500 focus:outline-none"
    >
      <option value="">{label}: ask when connecting</option>
      {ids.map((id) => (
        <option key={id} value={makeRef(id)}>
          {label}: {id}
        </option>
      ))}
    </select>
  );
}

function ForwardRow({ f, onChange, onRemove }: { f: StoredForward; onChange: (p: Partial<StoredForward>) => void; onRemove: () => void }) {
  const num = (v: string) => Number(v.replace(/\D/g, "")) || 0;
  return (
    <div className="flex flex-col gap-2 rounded border-hairline border-bezel-500 p-2">
      <div className="flex gap-2">
        <select
          value={f.kind}
          onChange={(e) => onChange({ kind: e.target.value as StoredForward["kind"] })}
          aria-label="Forward type"
          className="h-11 rounded border-hairline border-field-500 bg-chassis-800 px-2 text-base text-text-hi focus:border-accent-500 focus:outline-none"
        >
          <option value="local">Local (-L)</option>
          <option value="remote">Remote (-R)</option>
          <option value="dynamic">SOCKS (-D)</option>
        </select>
        <Input value={f.name} onChange={(v) => onChange({ name: v })} placeholder="Name" />
        <RemoveButton label={`Remove forward ${f.name}`} onClick={onRemove} />
      </div>
      <div className="flex items-center gap-2">
        <Input value={String(f.bind_port || "")} onChange={(v) => onChange({ bind_port: num(v) })} placeholder="Local port" />
        {f.kind !== "dynamic" && (
          <>
            <span className="text-text-lo">→</span>
            <Input value={f.target_host ?? ""} onChange={(v) => onChange({ target_host: v })} placeholder="Target host" />
            <Input value={String(f.target_port || "")} onChange={(v) => onChange({ target_port: num(v) })} placeholder="Port" width="w-[64px]" />
          </>
        )}
      </div>
      <Check label="Start when the host connects" on={f.auto_start ?? false} onChange={(v) => onChange({ auto_start: v })} />
    </div>
  );
}

function AddButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="flex h-8 items-center gap-2 self-start rounded px-2 text-micro text-text-mid transition-colors duration-hover hover:bg-chassis-700 hover:text-text-hi">
      <IconPlus size={12} />
      {children}
    </button>
  );
}

function RemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label} className="flex h-9 w-9 shrink-0 items-center justify-center rounded text-text-lo transition-colors duration-hover hover:bg-chassis-700 hover:text-red-500">
      <IconTrash size={14} />
    </button>
  );
}

/** Two clicks within 3 s: one stray click must not delete a host. */
function DeleteButton({ onDelete }: { onDelete: () => void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      onClick={() => (armed ? onDelete() : setArmed(true))}
      className={`flex h-9 items-center justify-center gap-2 rounded text-small transition-colors duration-hover ${armed ? "bg-red-500 text-chassis-900" : "text-text-lo hover:bg-chassis-800 hover:text-red-500"}`}
    >
      <IconTrash size={14} />
      {armed ? "Click again to delete this host" : "Delete host"}
    </button>
  );
}
