import { useCallback, useEffect, useState } from "react";
import { knownHostsList, knownHostsRemove, type KnownHost, type KnownHosts } from "@/lib/knownHosts";
import { IconRefresh, IconShield } from "./icons";
import { Body, CardGrid, DeleteButton, EmptyState, Fact, ItemCard, Page, PanelCard, Pill, SearchBar, Section, SidePanel, Toolbar, ToolbarButton } from "./PageKit";

/**
 * Known Hosts: the server keys this computer trusts, from the same
 * `known_hosts` file connections verify against (and OpenSSH reads).
 *
 * Removing an entry is how a legitimately rotated key is accepted: a changed
 * key is refused under every policy (§18.6), so the old one has to go first,
 * on purpose, by someone who checked. Removal sends back the exact line it
 * listed, and the backend refuses if the file has changed since.
 */
export function KnownHostsPage() {
  const [data, setData] = useState<KnownHosts | null>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<KnownHost | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    knownHostsList().then(setData).catch((e: unknown) => setError(String(e)));
  }, []);
  useEffect(load, [load]);

  const entries = data?.entries ?? [];
  const q = query.trim().toLowerCase();
  const shown = entries.filter((e) => !q || [e.hosts, e.algorithm, e.fingerprint].some((f) => f.toLowerCase().includes(q)));

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <Page>
        <SearchBar value={query} onChange={setQuery} placeholder="Search known hosts…" />
        <Toolbar>
          <ToolbarButton onClick={load} title="Reload the file">
            <IconRefresh /> Reload
          </ToolbarButton>
          {data && <span className="num ml-auto truncate text-micro text-text-lo">{data.path}</span>}
        </Toolbar>
        {error && <p className="num mx-6 mb-3 rounded border-hairline border-red-500 p-2 text-micro text-red-500">{error}</p>}
        <Body>
          <Section title="Known Hosts" count={q ? `${shown.length} of ${entries.length}` : entries.length}>
            {data && entries.length === 0 ? (
              <EmptyState icon={<IconShield size={22} />} title="No known hosts yet">
                The first time you connect to a server, its key is recorded here. From then on a different key is refused.
              </EmptyState>
            ) : shown.length === 0 && q ? (
              <p className="py-8 text-center text-small text-text-lo">No entry matches “{query.trim()}”.</p>
            ) : (
              <CardGrid>
                {shown.map((e) => (
                  <ItemCard
                    key={`${e.line}:${e.text}`}
                    tile={<IconShield size={22} />}
                    tileColor={e.marker === "@revoked" ? "var(--red-500)" : "var(--chassis-700)"}
                    title={<span className="num">{e.hosts}</span>}
                    sub={<span className="num truncate">{e.algorithm} {e.fingerprint ? e.fingerprint.replace(/^SHA256:/, "").slice(0, 16) + "…" : "(unreadable key)"}</span>}
                    badge={e.marker ? <Pill tone={e.marker === "@revoked" ? "bad" : "warn"}>{e.marker.slice(1)}</Pill> : undefined}
                    selected={open?.line === e.line && open.text === e.text}
                    onClick={() => setOpen(e)}
                    label={`Known host ${e.hosts}`}
                  />
                ))}
              </CardGrid>
            )}
          </Section>
        </Body>
      </Page>

      {open && (
        <SidePanel title={open.hosts} onClose={() => setOpen(null)} error={error}>
          <PanelCard title="Server key">
            <Fact label="Hosts">{open.hosts}</Fact>
            <Fact label="Type">{open.algorithm}</Fact>
            <Fact label="Fingerprint">{open.fingerprint || "(the key on this line does not parse)"}</Fact>
            {open.marker && <Fact label="Marker">{open.marker}</Fact>}
            <Fact label="Line">{open.line}</Fact>
          </PanelCard>
          {open.hashed && (
            <p className="text-micro text-text-lo">
              The host name is hashed (OpenSSH’s HashKnownHosts), so it cannot be shown. The fingerprint still identifies the key.
            </p>
          )}
          <PanelCard title="Remove">
            <p className="text-small text-text-mid">
              Remove this entry only if you have confirmed the server’s new key another way. The next connection then treats the server as one it has
              never seen.
            </p>
            <DeleteButton
              label="Remove from known hosts"
              onDelete={() =>
                void knownHostsRemove(open)
                  .then((d) => {
                    setData(d);
                    setOpen(null);
                  })
                  .catch((e: unknown) => setError(String(e)))
              }
            />
          </PanelCard>
        </SidePanel>
      )}
    </div>
  );
}
