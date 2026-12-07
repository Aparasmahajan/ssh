import { useMemo, useRef, useState } from "react";
import type { StoredHost } from "@/lib/workspace";
import { parseQuickConnect, type QuickTarget } from "@/lib/quickConnect";
import type { Environment } from "@/types";
import { IconFolder, IconPencil, IconPlus, IconSearch, IconServer, IconTerminal } from "./icons";

/**
 * The Hosts page: one box that both filters the hosts and quick-connects to
 * `user@host`, the two buttons people actually need (new host, local
 * terminal), and the hosts as cards. Click a card to connect; hover it for
 * SFTP and edit.
 *
 * Environment colour is the card's icon tile, the one place it shows.
 */
export const ENV_COLOR: Record<Environment, string> = {
  prod: "var(--env-prod)",
  stage: "var(--env-stage)",
  dev: "var(--env-dev)",
  test: "var(--env-test)",
  customer: "var(--env-customer)",
};

/** The tile colour for a host's OS, as Termius shows it; a default otherwise. */
export function osColor(os: string): string {
  const o = os.toLowerCase();
  if (o.includes("ubuntu")) return "var(--os-ubuntu)";
  if (o.includes("debian")) return "var(--os-debian)";
  if (/(red ?hat|rhel|centos|fedora|rocky|alma)/.test(o)) return "var(--os-redhat)";
  if (o.includes("windows")) return "var(--os-windows)";
  if (o.includes("alpine")) return "var(--os-alpine)";
  return "var(--os-default)";
}

export function HostsPage({
  hosts,
  selectedId,
  onConnect,
  onSftp,
  onEdit,
  onNewHost,
  onLocalShell,
  onQuickConnect,
}: {
  hosts: readonly StoredHost[];
  /** The host open in the side panel, outlined. */
  selectedId: string | null;
  onConnect: (h: StoredHost) => void;
  onSftp: (h: StoredHost) => void;
  onEdit: (h: StoredHost) => void;
  onNewHost: () => void;
  onLocalShell: () => void;
  onQuickConnect: (t: QuickTarget) => void;
}) {
  const [query, setQuery] = useState("");
  const box = useRef<HTMLInputElement>(null);
  const quick = parseQuickConnect(query);

  // Substring over the fields people type: name, address, user, tags, env.
  // O(hosts × fields) per keystroke; fine at the thousands this page shows.
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || quick) return hosts;
    return hosts.filter((h) =>
      [h.name, h.address, h.environment, h.os, ...h.tags, ...h.identities.map((i) => i.user)].some((f) => f.toLowerCase().includes(q)),
    );
  }, [hosts, query, quick]);

  const only = shown.length === 1 && query.trim() && !quick ? shown[0] : undefined;
  const canConnect = quick !== null || only !== undefined;
  const connect = () => {
    if (quick) onQuickConnect(quick);
    else if (only) onConnect(only);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-chassis-900">
      {/* Search / quick connect */}
      <div className="shrink-0 px-6 pt-5">
        <form
          className="flex h-11 items-center gap-3 rounded border-hairline border-transparent bg-chassis-700 pl-4 pr-1 transition-colors duration-hover focus-within:border-accent-500"
          onSubmit={(e) => {
            e.preventDefault();
            connect();
          }}
        >
          <span className="text-text-lo">
            <IconSearch />
          </span>
          <input
            ref={box}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setQuery("")}
            placeholder="Find a host or ssh user@hostname…"
            spellCheck={false}
            aria-label="Find a host, or connect to user@hostname"
            className="h-full min-w-0 flex-1 bg-transparent text-base text-text-hi placeholder:text-text-mid focus:outline-none"
          />
          {quick && <span className="num hidden text-micro text-text-lo sm:inline">port {quick.port}</span>}
          <button
            type="submit"
            disabled={!canConnect}
            className="h-9 shrink-0 rounded bg-accent-500 px-5 text-base font-medium text-text-hi transition-opacity duration-hover hover:brightness-110 disabled:cursor-not-allowed disabled:bg-rail-600 disabled:text-text-lo"
          >
            Connect
          </button>
        </form>
      </div>

      {/* Toolbar */}
      <div className="flex shrink-0 items-center gap-2 px-6 py-3">
        <ToolbarButton onClick={onNewHost} primary>
          <IconPlus /> New host
        </ToolbarButton>
        <ToolbarButton onClick={onLocalShell}>
          <IconTerminal /> Terminal
        </ToolbarButton>
      </div>

      {/* Cards */}
      <div className="min-h-0 flex-1 overflow-auto px-6 pb-6">
        <div className="mb-3 flex items-baseline gap-2">
          <h2 className="text-large font-semibold text-text-hi">Hosts</h2>
          <span className="num text-micro text-text-lo">
            {query.trim() && !quick ? `${shown.length} of ${hosts.length}` : hosts.length}
          </span>
        </div>

        {hosts.length === 0 ? (
          <Empty onNewHost={onNewHost} onFocusBox={() => box.current?.focus()} />
        ) : shown.length === 0 ? (
          <p className="py-8 text-center text-small text-text-lo">No host matches “{query.trim()}”.</p>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-3">
            {shown.map((h) => (
              <HostCard
                key={h.id}
                host={h}
                selected={h.id === selectedId}
                onConnect={() => onConnect(h)}
                onSftp={() => onSftp(h)}
                onEdit={() => onEdit(h)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function HostCard({ host, selected, onConnect, onSftp, onEdit }: { host: StoredHost; selected: boolean; onConnect: () => void; onSftp: () => void; onEdit: () => void }) {
  const users = [...new Set(host.identities.map((i) => i.user).filter(Boolean))];
  const sub = ["ssh", users[0], users.length > 1 ? `+${users.length - 1}` : ""].filter(Boolean).join(", ");
  return (
    <div
      className={`group relative flex h-[72px] items-center gap-4 rounded border-2 bg-chassis-800 pl-3 pr-2 transition-colors duration-hover hover:bg-chassis-700
        ${selected ? "border-accent-500" : "border-transparent"}`}
    >
      {/* The whole card connects; the hover buttons sit above it. */}
      <button type="button" onClick={onConnect} aria-label={`Connect to ${host.name}`} title={`Connect to ${host.name}`} className="absolute inset-0 rounded" />
      <span className="pointer-events-none flex h-12 w-12 shrink-0 items-center justify-center rounded text-text-hi" style={{ background: osColor(host.os) }}>
        <IconServer size={24} />
      </span>
      <span className="pointer-events-none flex min-w-0 flex-1 flex-col">
        <span className="truncate text-base font-semibold text-text-hi">{host.name || host.address}</span>
        <span className="flex min-w-0 items-center gap-2 text-small text-text-lo">
          <span className="truncate">{sub}</span>
          {/* Environment stays visible: prod in red is a safety cue. */}
          <span className="flex shrink-0 items-center gap-1 text-micro capitalize">
            <span className="h-[6px] w-[6px] rounded-full" style={{ background: ENV_COLOR[host.environment] }} aria-hidden />
            {host.environment}
          </span>
        </span>
      </span>
      <span className="relative flex gap-1 opacity-0 transition-opacity duration-hover focus-within:opacity-100 group-hover:opacity-100">
        <CardAction label={`Open SFTP to ${host.name}`} onClick={onSftp}>
          <IconFolder />
        </CardAction>
        <CardAction label={`Edit ${host.name}`} onClick={onEdit}>
          <IconPencil />
        </CardAction>
      </span>
    </div>
  );
}

function CardAction({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex h-8 w-8 items-center justify-center rounded text-text-mid transition-colors duration-hover hover:bg-chassis-900 hover:text-accent-500"
    >
      {children}
    </button>
  );
}

function ToolbarButton({ onClick, primary, children }: { onClick: () => void; primary?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex h-10 items-center gap-2 rounded px-4 text-base font-medium transition-colors duration-hover
        ${primary ? "bg-chassis-700 text-text-hi hover:bg-field-500" : "text-text-hi hover:bg-chassis-800"}`}
    >
      {children}
    </button>
  );
}

function Empty({ onNewHost, onFocusBox }: { onNewHost: () => void; onFocusBox: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded border-hairline border-dashed border-bezel-500 px-6 py-12 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded bg-chassis-800 text-text-mid">
        <IconServer size={22} />
      </span>
      <p className="text-base font-medium text-text-hi">No hosts yet</p>
      <p className="max-w-[440px] text-small text-text-mid">
        Add a host to save it, or type <span className="num text-text-hi">user@hostname</span> in the box above to connect once.
      </p>
      <div className="mt-1 flex gap-2">
        <button type="button" onClick={onNewHost} className="h-9 rounded bg-accent-500 px-4 text-small font-medium text-text-hi hover:brightness-110">
          New host
        </button>
        <button type="button" onClick={onFocusBox} className="h-9 rounded px-4 text-small text-text-mid hover:bg-chassis-800 hover:text-text-hi">
          Quick connect
        </button>
      </div>
    </div>
  );
}
