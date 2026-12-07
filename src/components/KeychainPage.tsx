import { useCallback, useEffect, useMemo, useState } from "react";
import { keysList, type KeyInfo, type StoredHost } from "@/lib/workspace";
import {
  refId,
  vaultAudit,
  vaultChangePassword,
  vaultCreate,
  vaultList,
  vaultLock,
  vaultRemove,
  vaultSet,
  vaultSetAutoUnlock,
  vaultStatus,
  vaultUnlock,
  type AuditView,
  type VaultStatus,
} from "@/lib/vault";
import { Toggle } from "./controls";
import { IconKey, IconLock, IconPlus, IconRefresh, IconServer } from "./icons";
import {
  Body,
  CardGrid,
  DeleteButton,
  EmptyState,
  Fact,
  ItemCard,
  Labelled,
  Page,
  PanelCard,
  Pill,
  PrimaryButton,
  SearchBar,
  Section,
  SecondaryButton,
  SidePanel,
  TextField,
  Toolbar,
  ToolbarButton,
} from "./PageKit";

/**
 * Keychain, as Termius lays it out: everything you log in with, on one page.
 *
 *   Keys        private keys found in ~/.ssh (read-only: what they are and
 *               which hosts use them)
 *   Passwords   the encrypted vault (CLAUDE.md §12.3): create, unlock, add
 *               or replace, delete. Ids only — no command returns a secret
 *               (§18.14), so there is no reveal button anywhere.
 *   Identities  the user + key/password pairs on saved hosts; opening one
 *               edits its host.
 *
 * Vault settings (auto-unlock, master password, audit log) open in the side
 * panel, where the host editor opens on the Hosts page.
 */

type Panel =
  | { kind: "key"; key: KeyInfo }
  | { kind: "secret"; id: string | null }
  | { kind: "vault" }
  | null;

export function KeychainPage({ hosts, onEditHost }: { hosts: readonly StoredHost[]; onEditHost: (h: StoredHost) => void }) {
  const [query, setQuery] = useState("");
  const [keys, setKeys] = useState<KeyInfo[]>([]);
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [ids, setIds] = useState<string[]>([]);
  const [panel, setPanel] = useState<Panel>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const s = await vaultStatus();
      setStatus(s);
      setIds(s.unlocked ? await vaultList() : []);
    } catch (e) {
      setError(String(e));
    }
    keysList().then(setKeys).catch(() => setKeys([]));
  }, []);

  useEffect(() => {
    void refresh();
    // The vault auto-locks when idle; without a poll the page would show it
    // unlocked while every action fails with "the vault is locked".
    const t = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(t);
  }, [refresh]);

  const q = query.trim().toLowerCase();
  const has = (...fields: (string | null | undefined)[]) => !q || fields.some((f) => f?.toLowerCase().includes(q));

  /** Hosts whose identities use a key path / vault id, for "used by". */
  const usedBy = useMemo(() => {
    const byKey = new Map<string, StoredHost[]>();
    const bySecret = new Map<string, StoredHost[]>();
    const add = (m: Map<string, StoredHost[]>, k: string, h: StoredHost) => {
      const l = m.get(k) ?? [];
      if (!l.includes(h)) l.push(h);
      m.set(k, l);
    };
    for (const h of hosts) {
      for (const i of h.identities) {
        if (i.key_path) add(byKey, i.key_path, h);
        if (i.password_ref) add(bySecret, refId(i.password_ref), h);
        if (i.passphrase_ref) add(bySecret, refId(i.passphrase_ref), h);
      }
    }
    return { byKey, bySecret };
  }, [hosts]);

  const shownKeys = keys.filter((k) => has(k.name, k.algorithm, k.comment, k.fingerprint));
  const shownIds = ids.filter((id) => has(id));
  const identities = hosts.flatMap((h) => h.identities.map((i) => ({ h, i }))).filter(({ h, i }) => has(i.name, i.user, h.name, h.address));

  const unlocked = status?.unlocked ?? false;

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <Page>
        <SearchBar value={query} onChange={setQuery} placeholder="Search keys, passwords and identities…" />
        <Toolbar>
          <ToolbarButton primary onClick={() => setPanel({ kind: "secret", id: null })} disabled={!unlocked} title={unlocked ? undefined : "Unlock the vault first"}>
            <IconPlus /> Password
          </ToolbarButton>
          <ToolbarButton onClick={() => setPanel({ kind: "vault" })}>
            <IconLock /> Vault
          </ToolbarButton>
          {unlocked && (
            <ToolbarButton onClick={() => void vaultLock().then(refresh).catch((e: unknown) => setError(String(e)))}>Lock now</ToolbarButton>
          )}
          <ToolbarButton onClick={() => void refresh()} title="Reload">
            <IconRefresh />
          </ToolbarButton>
          {status && (
            <span className="ml-auto">
              {!status.exists ? <Pill tone="idle">no vault</Pill> : unlocked ? <Pill tone="live">vault unlocked</Pill> : <Pill tone="warn">vault locked</Pill>}
            </span>
          )}
        </Toolbar>
        {error && (
          <p className="num mx-6 mb-3 rounded border-hairline border-red-500 p-2 text-micro text-red-500">
            {error}{" "}
            <button type="button" className="ml-2 text-text-lo hover:text-text-hi" onClick={() => setError(null)}>
              dismiss
            </button>
          </p>
        )}
        <Body>
          <Section title="Keys" count={keys.length}>
            {keys.length === 0 ? (
              <EmptyState icon={<IconKey size={22} />} title="No keys found">
                Private keys in <span className="num text-text-hi">~/.ssh</span> show up here, and in the key picker of every host.
              </EmptyState>
            ) : (
              <CardGrid>
                {shownKeys.map((k) => (
                  <ItemCard
                    key={k.path}
                    tile={<IconKey size={22} />}
                    tileColor="var(--accent-900)"
                    title={k.name}
                    sub={<span className="num truncate">{[k.algorithm, k.encrypted ? "passphrase" : null, k.comment || null].filter(Boolean).join(", ")}</span>}
                    badge={<span className="num text-micro text-text-lo">{(usedBy.byKey.get(k.path) ?? []).length || ""}</span>}
                    selected={panel?.kind === "key" && panel.key.path === k.path}
                    onClick={() => setPanel({ kind: "key", key: k })}
                    label={`Key ${k.name}`}
                  />
                ))}
              </CardGrid>
            )}
          </Section>

          <Section title="Passwords" count={unlocked ? ids.length : undefined}>
            {!status ? (
              <p className="text-small text-text-lo">Checking the vault…</p>
            ) : !status.exists ? (
              <EmptyState
                icon={<IconLock size={22} />}
                title="No vault yet"
                action={<PrimaryButton onClick={() => setPanel({ kind: "vault" })}>Create vault</PrimaryButton>}
              >
                Passwords and key passphrases are kept in an encrypted vault, opened by a master password. Hosts refer to them by name; the
                secret itself never leaves the vault.
              </EmptyState>
            ) : !unlocked ? (
              <UnlockCard onUnlocked={() => void refresh()} />
            ) : ids.length === 0 ? (
              <EmptyState
                icon={<IconLock size={22} />}
                title="Nothing stored yet"
                action={<PrimaryButton onClick={() => setPanel({ kind: "secret", id: null })}>New password</PrimaryButton>}
              >
                Passwords typed in the host editor or the connect dialog are saved here too.
              </EmptyState>
            ) : (
              <CardGrid>
                {shownIds.map((id) => {
                  const users = usedBy.bySecret.get(id) ?? [];
                  return (
                    <ItemCard
                      key={id}
                      tile={<IconLock size={22} />}
                      tileColor="var(--chassis-700)"
                      title={<span className="num">{id}</span>}
                      sub={users.length ? `used by ${users.map((h) => h.name).join(", ")}` : "not used by a host"}
                      selected={panel?.kind === "secret" && panel.id === id}
                      onClick={() => setPanel({ kind: "secret", id })}
                      label={`Password ${id}`}
                    />
                  );
                })}
              </CardGrid>
            )}
          </Section>

          <Section title="Identities" count={identities.length}>
            {identities.length === 0 ? (
              <p className="text-small text-text-lo">Identities are the logins on your saved hosts. Add a host to see them here.</p>
            ) : (
              <CardGrid>
                {identities.map(({ h, i }) => (
                  <ItemCard
                    key={`${h.id}/${i.id}`}
                    tile={<IconServer size={22} />}
                    tileColor="var(--os-default)"
                    title={i.user || "(no user)"}
                    sub={
                      <span className="truncate">
                        {h.name}
                        {" · "}
                        {[i.key_path ? "key" : null, i.password_ref ? "password" : null, i.use_agent !== false ? "agent" : null].filter(Boolean).join(", ") || "no credentials"}
                      </span>
                    }
                    badge={i.read_only ? <Pill tone="warn">read-only</Pill> : undefined}
                    onClick={() => onEditHost(h)}
                    label={`Edit ${h.name}`}
                  />
                ))}
              </CardGrid>
            )}
          </Section>
        </Body>
      </Page>

      {panel?.kind === "key" && <KeyPanel k={panel.key} hosts={usedBy.byKey.get(panel.key.path) ?? []} onClose={() => setPanel(null)} onEditHost={onEditHost} />}
      {panel?.kind === "secret" && (
        <SecretPanel
          id={panel.id}
          ids={ids}
          unlocked={unlocked}
          hosts={panel.id ? usedBy.bySecret.get(panel.id) ?? [] : []}
          onClose={() => setPanel(null)}
          onChanged={(next, open) => {
            setIds(next);
            setPanel(open === undefined ? null : { kind: "secret", id: open });
            void refresh();
          }}
        />
      )}
      {panel?.kind === "vault" && status && <VaultPanel status={status} onClose={() => setPanel(null)} onChanged={() => void refresh()} />}
    </div>
  );
}

function UnlockCard({ onUnlocked }: { onUnlocked: () => void }) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unlock = async () => {
    setBusy(true);
    setError(null);
    try {
      await vaultUnlock(pw);
      setPw("");
      onUnlocked();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex max-w-[560px] flex-col gap-3 rounded bg-chassis-800 p-4">
      <p className="text-base font-medium text-text-hi">The vault is locked</p>
      <div className="flex gap-2">
        <TextField type="password" value={pw} onChange={setPw} placeholder="Master password" onEnter={() => pw && void unlock()} />
        <button
          type="button"
          disabled={!pw || busy}
          onClick={() => void unlock()}
          className="h-11 shrink-0 rounded bg-accent-500 px-5 text-base font-medium text-text-hi hover:brightness-110 disabled:cursor-not-allowed disabled:bg-rail-600 disabled:text-text-lo"
        >
          {busy ? "Unlocking…" : "Unlock"}
        </button>
      </div>
      {error && <p className="num text-small text-red-500">{error}</p>}
    </div>
  );
}

function KeyPanel({ k, hosts, onClose, onEditHost }: { k: KeyInfo; hosts: StoredHost[]; onClose: () => void; onEditHost: (h: StoredHost) => void }) {
  return (
    <SidePanel title={k.name} onClose={onClose}>
      <PanelCard title="Key">
        <Fact label="Type">{k.algorithm}</Fact>
        <Fact label="Fingerprint">{k.fingerprint ?? "(no public key to read)"}</Fact>
        <Fact label="Comment">{k.comment || "—"}</Fact>
        <Fact label="Passphrase">{k.encrypted ? "yes" : "no"}</Fact>
        <Fact label="Public key">{k.has_public ? `${k.path}.pub` : "missing"}</Fact>
        <Fact label="File">{k.path}</Fact>
      </PanelCard>
      <PanelCard title="Used by">
        {hosts.length === 0 ? (
          <p className="text-small text-text-lo">No saved host uses this key. Pick it in a host’s Login section.</p>
        ) : (
          hosts.map((h) => (
            <button key={h.id} type="button" onClick={() => onEditHost(h)} className="flex h-9 items-center gap-2 rounded px-2 text-left text-small text-text-hi hover:bg-chassis-700">
              <IconServer size={14} />
              <span className="truncate">{h.name}</span>
              <span className="num ml-auto text-micro text-text-lo">{h.address}</span>
            </button>
          ))
        )}
      </PanelCard>
      <p className="text-micro text-text-lo">
        Keys are read from <span className="num">~/.ssh</span> and never copied into OpsPilot’s config, so the same key works in OpenSSH.
      </p>
    </SidePanel>
  );
}

function SecretPanel({
  id,
  ids,
  unlocked,
  hosts,
  onClose,
  onChanged,
}: {
  id: string | null;
  ids: string[];
  unlocked: boolean;
  hosts: StoredHost[];
  onClose: () => void;
  /** New id list; `open` is the record to keep showing, undefined to close. */
  onChanged: (ids: string[], open?: string) => void;
}) {
  const [name, setName] = useState(id ?? "");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setName(id ?? "");
    setSecret("");
    setError(null);
  }, [id]);

  const target = (id ?? name).trim();
  const overwriting = id === null && ids.includes(target);
  const run = async (f: () => Promise<string[]>, open?: string) => {
    setBusy(true);
    setError(null);
    try {
      onChanged(await f(), open);
      setSecret("");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SidePanel
      title={id ? id : "New password"}
      onClose={onClose}
      error={error}
      footer={
        <PrimaryButton disabled={!unlocked || busy || !target || !secret} onClick={() => void run(() => vaultSet(target, secret), target)}>
          {id ? "Replace password" : "Save"}
        </PrimaryButton>
      }
    >
      <PanelCard title={id ? "Replace" : "Password"}>
        {id === null && (
          <Labelled label="Name" hint={<>Hosts refer to it as <span className="num">vault:{target || "name"}</span>.</>}>
            <TextField value={name} onChange={setName} placeholder="prod-web/deploy" mono autoFocus />
          </Labelled>
        )}
        <Labelled label={id ? "New password" : "Password"}>
          <TextField type="password" value={secret} onChange={setSecret} placeholder="••••••••" autoFocus={id !== null} />
        </Labelled>
        {overwriting && (
          <p className="text-micro text-warn-500">
            <span className="num">{target}</span> already exists and will be replaced.
          </p>
        )}
        <p className="text-micro text-text-lo">
          Stored passwords cannot be shown: no command returns one. Connecting resolves the name natively, so the password never reaches this
          window.
        </p>
      </PanelCard>
      {id && (
        <>
          <PanelCard title="Used by">
            {hosts.length === 0 ? <p className="text-small text-text-lo">No saved host uses it.</p> : hosts.map((h) => <p key={h.id} className="text-small text-text-hi">{h.name}</p>)}
          </PanelCard>
          <DeleteButton label="Delete password" disabled={busy} onDelete={() => void run(() => vaultRemove(id))} />
        </>
      )}
    </SidePanel>
  );
}

function VaultPanel({ status, onClose, onChanged }: { status: VaultStatus; onClose: () => void; onChanged: () => void }) {
  const [pw, setPw] = useState("");
  const [again, setAgain] = useState("");
  const [audit, setAudit] = useState<AuditView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mismatch = again.length > 0 && pw !== again;

  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await f();
      setPw("");
      setAgain("");
      onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!status.exists) {
    return (
      <SidePanel
        title="Create vault"
        onClose={onClose}
        error={error}
        footer={
          <PrimaryButton disabled={busy || pw.length < 8 || mismatch || !again} onClick={() => void run(() => vaultCreate(pw))}>
            {busy ? "Creating…" : "Create vault"}
          </PrimaryButton>
        }
      >
        {/* §12.3: a mistake here is unrecoverable, so it is said before the field. */}
        <p className="rounded border-hairline border-warn-500 p-3 text-small text-text-mid">
          This password is the <span className="text-warn-500">only</span> way in on another machine, and it cannot be reset. On this PC the
          vault can unlock by itself from your OS keychain, which keeps a copy of the derived key, never this password. Copying{" "}
          <span className="num">vault.bin</span> to another machine and typing this password is all you need to recover.
        </p>
        <PanelCard title="Master password">
          <TextField type="password" value={pw} onChange={setPw} placeholder="At least 8 characters" autoFocus />
          <TextField type="password" value={again} onChange={setAgain} placeholder="Repeat" invalid={mismatch} />
          {mismatch && <p className="text-micro text-red-500">The passwords do not match.</p>}
        </PanelCard>
      </SidePanel>
    );
  }

  return (
    <SidePanel title="Vault" onClose={onClose} error={error}>
      <PanelCard title="Status">
        <Fact label="State">{status.unlocked ? "unlocked" : "locked"}</Fact>
        <Fact label="Passwords">{status.unlocked ? status.records : "—"}</Fact>
        <Fact label="Auto-lock">{Math.round(status.idleTimeoutSecs / 60)} min idle</Fact>
        <Fact label="File">{status.path}</Fact>
        {status.unlocked && (
          <SecondaryButton disabled={busy} onClick={() => void run(() => vaultLock())}>
            Lock now
          </SecondaryButton>
        )}
      </PanelCard>
      <PanelCard>
        <Toggle
          label="Unlock automatically on this PC"
          hint={
            !status.autoUnlock
              ? "Off: the master password is asked at every launch and after the idle timeout."
              : status.keychain === "remembered"
                ? "On: the OS keychain holds a copy of the vault key (never your master password). Anyone using this logged-in desktop can open the vault."
                : status.keychain === "unavailable"
                  ? "On, but no keychain service answered (is GNOME Keyring or KWallet running?)."
                  : "On: unlock once with the master password and it is remembered."
          }
          on={status.autoUnlock}
          onChange={(on) => void run(() => vaultSetAutoUnlock(on))}
        />
      </PanelCard>
      {status.unlocked && (
        <PanelCard title="Change master password">
          <TextField type="password" value={pw} onChange={setPw} placeholder="New master password" />
          <TextField type="password" value={again} onChange={setAgain} placeholder="Repeat" invalid={mismatch} />
          <p className="text-micro text-text-lo">
            Every password is re-encrypted. The old master password stops working at once, on every machine holding a copy of this file.
          </p>
          <SecondaryButton disabled={busy || pw.length < 8 || mismatch || !again} onClick={() => void run(() => vaultChangePassword(pw))}>
            Re-encrypt
          </SecondaryButton>
        </PanelCard>
      )}
      {status.unlocked && (
        <PanelCard title="Audit log">
          {!audit ? (
            <SecondaryButton onClick={() => void vaultAudit().then(setAudit).catch((e: unknown) => setError(String(e)))}>Show audit log</SecondaryButton>
          ) : (
            <>
              {audit.brokenAt !== null && (
                <p className="rounded border-hairline border-red-500 p-2 text-micro text-red-500">
                  The hash chain breaks at entry <span className="num">{audit.brokenAt}</span>: the log was edited outside OpsPilot, and entries
                  from there on cannot be trusted.
                </p>
              )}
              {audit.entries.length === 0 ? (
                <p className="text-micro text-text-lo">No entries.</p>
              ) : (
                <ul className="max-h-64 overflow-y-auto">
                  {audit.entries
                    .slice()
                    .reverse()
                    .map((e) => (
                      <li key={e.seq} className="flex gap-2 py-[1px] text-micro">
                        <span className="num w-8 shrink-0 text-right text-text-lo">{e.seq}</span>
                        <span className="w-24 shrink-0 text-text-mid">{e.action}</span>
                        <span className="num truncate text-text-lo">{e.id}</span>
                      </li>
                    ))}
                </ul>
              )}
              <p className="text-micro text-text-lo">A cut-off tail still verifies: the chain shows edits, it cannot prove nothing was removed from the end.</p>
            </>
          )}
        </PanelCard>
      )}
    </SidePanel>
  );
}
