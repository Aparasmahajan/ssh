import { useCallback, useEffect, useMemo, useState } from "react";
import { forwardList, forwardStart, forwardStop, type ForwardStatus, type StoredForward, type StoredForwardKind, type StoredHost } from "@/lib/workspace";
import { humanSize, sshConnections, type ConnectionInfo } from "@/lib/remote";
import { Switch } from "./controls";
import { IconPlay, IconPlus, IconStop, IconTunnel } from "./icons";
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
 * Port Forwarding, the way Termius does it: every rule is a card, saved with
 * the host it runs over, and started or stopped from the card. "New
 * forwarding" opens a wizard on the right: pick the type (each explained),
 * then the host, the port to open, and where it leads.
 *
 * Rules live in the host's `forwards` in the workspace TOML, so a rule made
 * here also shows in the host editor and auto-starts with the host if asked.
 * A running forward has the saved rule's id, which is how a card knows its
 * state. Tunnels started some other way (and not saved) are listed too, so
 * nothing open is invisible.
 *
 * Counters are polled at 10 Hz while the page is open (§13.1 rule 8).
 */

const KIND: Record<StoredForwardKind, { title: string; flag: string; color: string; explain: string }> = {
  local: {
    title: "Local",
    flag: "-L",
    color: "var(--accent-500)",
    explain: "Open a port on this computer that leads to an address the host can reach. For a database or web UI behind the host.",
  },
  remote: {
    title: "Remote",
    flag: "-R",
    color: "var(--violet-400)",
    explain: "Open a port on the host that leads back to an address this computer can reach. For showing a local dev server to the host.",
  },
  dynamic: {
    title: "Dynamic",
    flag: "-D",
    color: "var(--cyan-400)",
    explain: "A SOCKS5 proxy on this computer: point a browser at it and its traffic goes out through the host.",
  },
};

type Rule = { host: StoredHost; f: StoredForward };
type Draft = { hostId: string; f: StoredForward; isNew: boolean; from: string | null };

export function ForwardsPage({
  hosts,
  onSaveHost,
  connectHost,
}: {
  hosts: readonly StoredHost[];
  onSaveHost: (h: StoredHost) => Promise<void>;
  /** Connect a saved host (the connect dialog); null if cancelled. */
  connectHost: (h: StoredHost) => Promise<ConnectionInfo | null>;
}) {
  const [query, setQuery] = useState("");
  const [live, setLive] = useState<ForwardStatus[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);

  const refresh = useCallback(() => {
    forwardList().then(setLive).catch(() => undefined);
  }, []);
  useEffect(() => {
    refresh();
    const t = window.setInterval(refresh, 100);
    return () => window.clearInterval(t);
  }, [refresh]);

  const rules: Rule[] = useMemo(() => hosts.flatMap((host) => host.forwards.map((f) => ({ host, f }))), [hosts]);
  const byId = useMemo(() => new Map(live.map((s) => [s.id, s])), [live]);
  const savedIds = new Set(rules.map((r) => r.f.id));
  const unsaved = live.filter((s) => !savedIds.has(s.id));

  const q = query.trim().toLowerCase();
  const shown = rules.filter(
    ({ host, f }) => !q || [f.name, host.name, host.address, f.target_host ?? "", String(f.bind_port), f.kind].some((x) => x.toLowerCase().includes(q)),
  );

  /** A live connection to `h`, connecting through the dialog if there is none. */
  const connectionFor = async (h: StoredHost): Promise<ConnectionInfo | null> => {
    const open = await sshConnections().catch(() => [] as ConnectionInfo[]);
    const names = h.identities.map((i) => i.name);
    const found = open.find((c) => c.host === h.address && c.port === h.port && names.includes(c.identity));
    return found ?? connectHost(h);
  };

  const start = async ({ host, f }: Rule) => {
    setError(null);
    setBusy(f.id);
    try {
      const c = await connectionFor(host);
      if (!c) return;
      await forwardStart({
        connectionKey: c.key,
        id: f.id,
        kind: f.kind,
        bindAddress: f.bind_address,
        bindPort: f.bind_port,
        ...(f.kind !== "dynamic" ? { targetHost: f.target_host ?? "", targetPort: f.target_port ?? 0 } : {}),
      });
      refresh();
    } catch (e) {
      setError(`${f.name}: ${String(e)}`);
    } finally {
      setBusy(null);
    }
  };
  const stop = async (id: string) => {
    setError(null);
    try {
      await forwardStop(id);
      refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  const newRule = () => {
    const first = hosts[0];
    setDraft({
      hostId: first?.id ?? "",
      isNew: true,
      from: null,
      f: {
        id: `f-${Date.now().toString(36)}`,
        name: "",
        kind: "local",
        // Loopback, never 0.0.0.0 (§18.11): the other default exposes a tunnel
        // into production to the whole local network.
        bind_address: "127.0.0.1",
        bind_port: 0,
        target_host: "",
        target_port: null,
        auto_start: false,
      },
    });
  };

  const save = async (d: Draft) => {
    const host = hosts.find((h) => h.id === d.hostId);
    if (!host) throw new Error("pick a host");
    const f: StoredForward = {
      ...d.f,
      name: d.f.name.trim() || defaultName(d.f),
      target_host: d.f.kind === "dynamic" ? null : d.f.target_host?.trim() || null,
      target_port: d.f.kind === "dynamic" ? null : d.f.target_port ?? null,
    };
    // Moved to another host: take it off the old one first.
    if (d.from && d.from !== host.id) {
      const old = hosts.find((h) => h.id === d.from);
      if (old) await onSaveHost({ ...old, forwards: old.forwards.filter((x) => x.id !== f.id) });
    }
    const exists = host.forwards.some((x) => x.id === f.id);
    await onSaveHost({ ...host, forwards: exists ? host.forwards.map((x) => (x.id === f.id ? f : x)) : [...host.forwards, f] });
    setDraft(null);
  };

  const remove = async (d: Draft) => {
    const host = hosts.find((h) => h.id === (d.from ?? d.hostId));
    if (byId.has(d.f.id)) await forwardStop(d.f.id).catch(() => undefined);
    if (host) await onSaveHost({ ...host, forwards: host.forwards.filter((x) => x.id !== d.f.id) });
    setDraft(null);
  };

  const running = live.length;

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <Page>
        <SearchBar value={query} onChange={setQuery} placeholder="Search port forwarding rules…" />
        <Toolbar>
          <ToolbarButton primary onClick={newRule} disabled={hosts.length === 0} title={hosts.length === 0 ? "Save a host first" : undefined}>
            <IconPlus /> New forwarding
          </ToolbarButton>
          <span className="ml-auto">{running > 0 ? <Pill tone="live">{running} running</Pill> : <Pill tone="idle">none running</Pill>}</span>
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
          <Section title="Port Forwarding" count={q ? `${shown.length} of ${rules.length}` : rules.length}>
            {rules.length === 0 ? (
              <EmptyState
                icon={<IconTunnel size={22} />}
                title="No forwarding rules yet"
                action={hosts.length > 0 ? <PrimaryButton onClick={newRule}>New forwarding</PrimaryButton> : undefined}
              >
                {hosts.length === 0
                  ? "A rule runs over a saved host. Add a host on the Hosts page first."
                  : "Reach a database behind a host, show a local server to a host, or proxy a browser through one."}
              </EmptyState>
            ) : shown.length === 0 ? (
              <p className="py-8 text-center text-small text-text-lo">No rule matches “{query.trim()}”.</p>
            ) : (
              <CardGrid>
                {shown.map((r) => {
                  const st = byId.get(r.f.id);
                  const k = KIND[r.f.kind];
                  return (
                    <ItemCard
                      key={r.f.id}
                      tile={<span className="num text-base font-semibold">{k.flag}</span>}
                      tileColor={st ? k.color : "var(--chassis-700)"}
                      title={r.f.name || defaultName(r.f)}
                      sub={<span className="num truncate">{route(r.f)} · {r.host.name}</span>}
                      badge={
                        st ? (
                          <Pill tone={st.errors > 0 ? "warn" : "live"}>
                            {humanSize(st.bytes_in + st.bytes_out)}
                            {st.active > 0 ? ` · ${st.active}` : ""}
                          </Pill>
                        ) : busy === r.f.id ? (
                          <Pill tone="idle">starting…</Pill>
                        ) : r.f.auto_start ? (
                          <span className="text-micro text-text-lo">auto</span>
                        ) : undefined
                      }
                      selected={draft?.f.id === r.f.id}
                      onClick={() => setDraft({ hostId: r.host.id, f: { ...r.f }, isNew: false, from: r.host.id })}
                      label={`Edit ${r.f.name}`}
                      actions={
                        st ? (
                          <CardAction label={`Stop ${r.f.name}`} onClick={() => void stop(r.f.id)} danger>
                            <IconStop />
                          </CardAction>
                        ) : (
                          <CardAction label={`Start ${r.f.name}`} onClick={() => void start(r)}>
                            <IconPlay />
                          </CardAction>
                        )
                      }
                    />
                  );
                })}
              </CardGrid>
            )}
          </Section>

          {unsaved.length > 0 && (
            <Section title="Running, not saved" count={unsaved.length}>
              <CardGrid>
                {unsaved.map((s) => (
                  <ItemCard
                    key={s.id}
                    tile={<span className="num text-base font-semibold">{KIND[s.kind].flag}</span>}
                    tileColor={KIND[s.kind].color}
                    title={<span className="num">{s.bound}</span>}
                    sub={<span className="num truncate">{s.target ? `→ ${s.target}` : "SOCKS5"}</span>}
                    badge={<Pill tone="live">{humanSize(s.bytes_in + s.bytes_out)}</Pill>}
                    onClick={() => void stop(s.id)}
                    label={`Stop ${s.bound}`}
                    actions={
                      <CardAction label={`Stop ${s.bound}`} onClick={() => void stop(s.id)} danger>
                        <IconStop />
                      </CardAction>
                    }
                  />
                ))}
              </CardGrid>
            </Section>
          )}
        </Body>
      </Page>

      {draft && (
        <RulePanel
          key={draft.f.id}
          draft={draft}
          hosts={hosts}
          running={byId.get(draft.f.id) ?? null}
          onClose={() => setDraft(null)}
          onSave={save}
          onDelete={draft.isNew ? null : remove}
          onStart={(d) => {
            const host = hosts.find((h) => h.id === d.hostId);
            if (host) void start({ host, f: d.f });
          }}
          onStop={(id) => void stop(id)}
        />
      )}
    </div>
  );
}

function defaultName(f: StoredForward): string {
  if (f.kind === "dynamic") return `SOCKS :${f.bind_port || "?"}`;
  return `${f.target_host || "?"}:${f.target_port ?? "?"}`;
}

function route(f: StoredForward): string {
  const bind = `${f.bind_address === "127.0.0.1" ? "" : f.bind_address}:${f.bind_port || "?"}`;
  if (f.kind === "dynamic") return `${bind} SOCKS5`;
  return `${bind} → ${f.target_host || "?"}:${f.target_port ?? "?"}`;
}

const portOk = (n: number | null | undefined) => typeof n === "number" && n >= 1 && n <= 65535;

function RulePanel({
  draft: initial,
  hosts,
  running,
  onClose,
  onSave,
  onDelete,
  onStart,
  onStop,
}: {
  draft: Draft;
  hosts: readonly StoredHost[];
  running: ForwardStatus | null;
  onClose: () => void;
  onSave: (d: Draft) => Promise<void>;
  onDelete: ((d: Draft) => Promise<void>) | null;
  onStart: (d: Draft) => void;
  onStop: (id: string) => void;
}) {
  const [d, setD] = useState(initial);
  // A new rule starts on the type step, as in Termius.
  const [step, setStep] = useState<"type" | "details">(initial.isNew ? "type" : "details");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const patch = (p: Partial<StoredForward>) => setD((x) => ({ ...x, f: { ...x.f, ...p } }));
  const num = (v: string) => (v.replace(/\D/g, "") === "" ? 0 : Math.min(65535, Number(v.replace(/\D/g, ""))));

  const f = d.f;
  const valid = Boolean(d.hostId) && portOk(f.bind_port) && f.bind_address.trim() !== "" && (f.kind === "dynamic" || (Boolean(f.target_host?.trim()) && portOk(f.target_port)));
  const exposed = !["127.0.0.1", "localhost", "::1"].includes(f.bind_address.trim());

  const run = async (g: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await g();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (step === "type") {
    return (
      <SidePanel title="New forwarding" onClose={onClose}>
        <p className="text-small text-text-mid">What should the tunnel do?</p>
        {(Object.keys(KIND) as StoredForwardKind[]).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => {
              patch({ kind: k });
              setStep("details");
            }}
            className={`flex items-start gap-3 rounded border-2 bg-chassis-800 p-4 text-left transition-colors duration-hover hover:bg-chassis-700 ${f.kind === k ? "border-accent-500" : "border-transparent"}`}
          >
            <span className="num flex h-10 w-10 shrink-0 items-center justify-center rounded text-base font-semibold text-text-hi" style={{ background: KIND[k].color }}>
              {KIND[k].flag}
            </span>
            <span className="flex flex-col gap-1">
              <span className="text-base font-semibold text-text-hi">{KIND[k].title} port forwarding</span>
              <span className="text-small text-text-mid">{KIND[k].explain}</span>
            </span>
          </button>
        ))}
      </SidePanel>
    );
  }

  const k = KIND[f.kind];
  // Where each end is, in words, per type.
  const bindWhere = f.kind === "remote" ? "on the host" : "on this computer";
  const targetWhere = f.kind === "remote" ? "reached from this computer" : "reached from the host";

  return (
    <SidePanel
      title={initial.isNew ? `New ${k.title.toLowerCase()} forwarding` : f.name || defaultName(f)}
      onClose={onClose}
      error={error}
      footer={
        <>
          {running ? (
            <SecondaryButton onClick={() => onStop(f.id)}>Stop</SecondaryButton>
          ) : (
            !initial.isNew && (
              <SecondaryButton disabled={!valid} onClick={() => onStart(d)}>
                Start
              </SecondaryButton>
            )
          )}
          <PrimaryButton disabled={!valid || busy} onClick={() => void run(() => onSave(d))}>
            {busy ? "Saving…" : "Save"}
          </PrimaryButton>
        </>
      }
    >
      <PanelCard>
        <div className="flex items-center gap-3">
          <span className="num flex h-10 w-10 shrink-0 items-center justify-center rounded text-base font-semibold text-text-hi" style={{ background: k.color }}>
            {k.flag}
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-base font-semibold text-text-hi">{k.title} port forwarding</span>
            <span className="text-micro text-text-lo">{k.explain}</span>
          </span>
        </div>
        <button type="button" onClick={() => setStep("type")} className="self-start text-small text-accent-500 hover:underline">
          Change type
        </button>
      </PanelCard>

      <PanelCard title="General">
        <Labelled label="Label">
          <TextField value={f.name} onChange={(v) => patch({ name: v })} placeholder={valid ? defaultName(f) : "Production database"} />
        </Labelled>
        <Labelled label="Host" hint="The tunnel runs over an SSH connection to this host.">
          <select
            value={d.hostId}
            onChange={(e) => setD((x) => ({ ...x, hostId: e.target.value }))}
            aria-label="Host"
            className="h-11 rounded border-hairline border-field-500 bg-chassis-800 px-2 text-base text-text-hi focus:border-accent-500 focus:outline-none"
          >
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name} ({h.address})
              </option>
            ))}
          </select>
        </Labelled>
      </PanelCard>

      <PanelCard title={f.kind === "dynamic" ? "SOCKS proxy" : "Listen"}>
        <div className="flex gap-2">
          <Labelled grow label={`Bind address, ${bindWhere}`}>
            <TextField value={f.bind_address} onChange={(v) => patch({ bind_address: v })} placeholder="127.0.0.1" mono />
          </Labelled>
          <Labelled label="Port">
            <TextField value={f.bind_port ? String(f.bind_port) : ""} onChange={(v) => patch({ bind_port: num(v) })} placeholder="8080" width="w-[88px]" mono invalid={f.bind_port !== 0 && !portOk(f.bind_port)} />
          </Labelled>
        </div>
        {exposed && (
          <p className="text-micro text-warn-500">
            Not loopback: anyone who can reach {f.kind === "remote" ? "the host" : "this computer"} on that address can use the tunnel.
          </p>
        )}
      </PanelCard>

      {f.kind !== "dynamic" && (
        <PanelCard title="Destination">
          <div className="flex gap-2">
            <Labelled grow label={`Address, ${targetWhere}`}>
              <TextField value={f.target_host ?? ""} onChange={(v) => patch({ target_host: v })} placeholder={f.kind === "remote" ? "127.0.0.1" : "db.internal"} mono />
            </Labelled>
            <Labelled label="Port">
              <TextField
                value={f.target_port ? String(f.target_port) : ""}
                onChange={(v) => patch({ target_port: num(v) || null })}
                placeholder="5432"
                width="w-[88px]"
                mono
              />
            </Labelled>
          </div>
        </PanelCard>
      )}

      <PanelCard>
        <label className="flex items-center gap-3">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-small text-text-hi">Start when the host connects</span>
            <span className="text-micro text-text-lo">Opening a terminal to the host also opens this tunnel.</span>
          </span>
          <Switch on={f.auto_start ?? false} onChange={(v) => patch({ auto_start: v })} label="Start when the host connects" />
        </label>
      </PanelCard>

      {running && (
        <PanelCard title="Running">
          <p className="num text-small text-text-mid">
            {running.bound}
            {running.target ? ` → ${running.target}` : ""} · {running.connections} connections · {humanSize(running.bytes_in)} in · {humanSize(running.bytes_out)} out
            {running.errors > 0 ? ` · ${running.errors} errors` : ""}
          </p>
          <p className="text-micro text-text-lo">Changes apply the next time it starts.</p>
        </PanelCard>
      )}

      {onDelete && <DeleteButton label="Delete rule" onDelete={() => void run(() => onDelete(d))} />}
    </SidePanel>
  );
}
