import { useCallback, useEffect, useState } from "react";
import { MODULES, useLayout, type ModuleId } from "@/state/layout";
import { PanelBoundary } from "./ModuleKit";

/** Modules whose panel keeps state worth keeping (a DB connection and its
 *  result, a selected row) — kept mounted after first use. */
const KEEP_MOUNTED: readonly ModuleId[] = ["docker", "databases", "kubernetes", "logs", "api"];
import { useSessions } from "@/state/sessions";
import { CHORD, inTerminal, isAppChord } from "@/lib/platform";
import { isFontZoomKey, useSettings } from "@/state/settings";
import { IS_DESKTOP } from "@/lib/runtime";
import type { ConnectionInfo } from "@/lib/remote";
import { openConnectionOf } from "@/lib/hostConnection";
import {
  configGeneration,
  emptyHost,
  forwardAutoStart,
  hostDelete,
  hostUpsert,
  workspaceList,
  workspaceLoad,
  type AutoStarted,
  type StoredHost,
} from "@/lib/workspace";
import type { Host } from "@/types";
import type { QuickTarget } from "@/lib/quickConnect";

import { Sidebar } from "./Sidebar";
import { HostsPage } from "./HostsPage";
import { StatusRail } from "./StatusRail";
import { SessionSurfacePlaceholder } from "./Placeholders";
import { Inspector } from "./Inspector";
import { CommandPalette, type PaletteAction } from "./CommandPalette";
import { ConnectDialog } from "./ConnectDialog";
import { SftpBrowser } from "./SftpBrowser";
import { SessionTabs } from "./SessionTabs";
import { HostEditor } from "./HostEditor";
import { ForwardsPage } from "./ForwardsPage";
import { KeychainPage } from "./KeychainPage";
import { SnippetsPage } from "./SnippetsPage";
import { KnownHostsPage } from "./KnownHostsPage";
import { DockerPanel } from "./DockerPanel";
import { ApiPanel } from "./ApiPanel";
import { DatabasesPanel } from "./DatabasesPanel";
import { LogsPanel } from "./LogsPanel";
import { FindBar } from "./FindBar";
import { AuthPrompt } from "./AuthPrompt";
import { useFind } from "@/state/find";
import { KubernetesPanel } from "./KubernetesPanel";
import { PaneTree } from "./PaneTree";
import { usePanes } from "@/state/panes";

/**
 * The shell, laid out like Termius: a tab strip across the top whose first
 * tabs are Home and SFTP, both pinned. Home shows a labelled sidebar (Hosts,
 * Keychain, Port Forwarding, Snippets, Known Hosts, Logs, then the Extras),
 * the chosen page, and that page's editor as a panel on the right. SFTP is
 * two file panes, each opened onto any host. Any other tab is a running
 * session, full width, with the inspector beside it if it is turned on.
 *
 * `fallbackHosts` were the web build's demo rows for the old tree; the Hosts
 * page reads saved hosts only, so they are no longer shown.
 */
export function AppShell(_props: { fallbackHosts: readonly Host[] }) {
  const { inspectorCollapsed, zoomed, activeModule } = useLayout();
  const { tabs, activeId, view, openLocal, openRemote } = useSessions();

  const [workspace, setWorkspace] = useState<string>("");
  // Module panels opened at least once; see KEEP_MOUNTED.
  const [visited, setVisited] = useState<ModuleId[]>([]);
  useEffect(() => {
    if ((KEEP_MOUNTED as readonly string[]).includes(activeModule) && !visited.includes(activeModule)) {
      setVisited((v) => [...v, activeModule]);
    }
  }, [activeModule, visited]);
  const [stored, setStored] = useState<StoredHost[]>([]);
  const [editing, setEditing] = useState<StoredHost | null>(null);
  const [connecting, setConnecting] = useState<{
    prefill?: StoredHost;
    sftp?: boolean;
    /** For an SFTP pane: hand the connection back instead of opening a tab. */
    resolve?: (c: ConnectionInfo | null) => void;
  } | null>(null);

  const [paletteOpen, setPaletteOpen] = useState(false);
  // The pinned SFTP tab: mounted on first visit, then kept (its panes and
  // folders survive a trip to Home). `sftpOpen` asks it to show a connection.
  const [sftpVisited, setSftpVisited] = useState(false);
  const [sftpOpen, setSftpOpen] = useState<{ conn: ConnectionInfo; n: number } | null>(null);
  // Saved forwards that were meant to come up with a host and did not. Held
  // here rather than in the forwards panel because the user may never open that
  // module, and a tunnel they configured to start automatically failing in
  // silence is exactly the kind of thing this app must not do.
  const [forwardFailures, setForwardFailures] = useState<AutoStarted[]>([]);
  // Stable identity: the keybinding effect depends on this, and an inline arrow
  // would tear down and re-register the window listener on every render.
  const togglePalette = useCallback(() => setPaletteOpen((v) => !v), []);
  useShellKeybindings(togglePalette);

  /* ---- Load the persisted workspace ------------------------------------- */
  const reload = useCallback(async (name: string) => {
    const ws = await workspaceLoad(name);
    setStored(ws.host ?? []);
  }, []);

  useEffect(() => {
    if (!IS_DESKTOP) return;
    void (async () => {
      try {
        const names = await workspaceList();
        const first = names[0] ?? "default";
        setWorkspace(first);
        await reload(first);
      } catch {
        // A broken config must not black-hole the app; the tree falls back to
        // the demo hosts and the user can still open a local shell.
        setStored([]);
      }
    })();
  }, [reload]);

  /* ---- Hot reload (§12.2) ------------------------------------------------ */
  //
  // "Editing production.toml in Vim makes hosts appear in the tree." Polled at
  // 1 Hz rather than pushed: a human editing a file cannot tell 1 Hz from
  // instant, one save produces several filesystem events, and a counter
  // collapses them into a single reparse.
  useEffect(() => {
    if (!IS_DESKTOP || !workspace) return;
    let seen = -1;
    let live = true;
    const tick = async () => {
      try {
        const g = await configGeneration();
        if (!live || g === seen) return;
        // The first reading only establishes the baseline; reloading on it
        // would reparse the workspace we have just loaded.
        const first = seen < 0;
        seen = g;
        if (!first) await reload(workspace);
      } catch {
        // A watcher that cannot start is "no hot reload", not an error to show.
      }
    };
    void tick();
    const t = window.setInterval(() => void tick(), 1000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [workspace, reload]);

  const activeTab = tabs.find((t) => t.id === activeId) ?? null;
  const home = activeTab === null && view === "home";
  const sftpView = activeTab === null && view === "sftp";
  const activeConnection: ConnectionInfo | null = activeTab?.connection ?? null;
  useEffect(() => {
    if (sftpView) setSftpVisited(true);
  }, [sftpView]);

  /** Connect a saved host through the dialog and hand the connection back. */
  const connectHost = (h: StoredHost) =>
    new Promise<ConnectionInfo | null>((resolve) => setConnecting({ prefill: pick(h), resolve }));

  /** Show a connection in the pinned SFTP tab, beside whatever it shows. */
  const showInSftp = (c: ConnectionInfo) => {
    setSftpOpen((o) => ({ conn: c, n: (o?.n ?? 0) + 1 }));
    useSessions.getState().goSftp();
  };

  /**
   * SFTP to a saved host: on its open connection if it has one (§8.1, no
   * dialog and no handshake), else through the connect dialog.
   */
  const openSftpFor = async (h: StoredHost, identity?: string) => {
    const c = await openConnectionOf(pick(h, identity), stored);
    if (c) showInSftp(c);
    else setConnecting({ prefill: pick(h, identity), sftp: true });
  };

  /** Show the Keychain page (the vault lives there). */
  const openKeychain = () => {
    useLayout.getState().setActiveModule("keychain");
    useSessions.getState().goHome();
  };

  /** Open the host panel, from wherever this was asked: it lives on Home. */
  const editHost = (h: StoredHost) => {
    setEditing(h);
    useLayout.getState().setActiveModule("workspace");
    useSessions.getState().goHome();
  };

  const saveHost = async (h: StoredHost) => {
    const ws = await hostUpsert(workspace || "default", h);
    setStored(ws.host ?? []);
    setEditing(null);
  };

  /** Save a host from the forwards page, leaving the host panel alone. */
  const saveForwardHost = async (h: StoredHost) => {
    const ws = await hostUpsert(workspace || "default", h);
    setStored(ws.host ?? []);
  };

  /** A one-off connection from the search box: a host that is never saved. */
  const quickConnect = (t: QuickTarget) => {
    const h = emptyHost();
    h.name = `${t.user}@${t.address}`;
    h.address = t.address;
    h.port = t.port;
    const first = h.identities[0];
    if (first) first.user = t.user;
    setConnecting({ prefill: h });
  };

  const removeHost = async (id: string) => {
    const ws = await hostDelete(workspace || "default", id);
    setStored(ws.host ?? []);
    setEditing(null);
  };

  /** Narrow a stored host to one identity, so the dialog prefills from it. */
  const pick = (h: StoredHost, identityName?: string): StoredHost =>
    identityName
      ? { ...h, identities: h.identities.filter((i) => i.name === identityName) }
      : h;


  const runPaletteAction = (a: PaletteAction) => {
    switch (a.kind) {
      case "open-shell":
        setConnecting({ prefill: pick(a.host, a.identity) });
        break;
      case "open-sftp":
        void openSftpFor(a.host, a.identity);
        break;
      case "local-shell":
        openLocal("", "local shell");
        break;
      case "new-host":
        editHost(emptyHost());
        break;
      case "edit-host":
        editHost(a.host);
        break;
      case "module":
        useLayout.getState().setActiveModule(a.module as never);
        useSessions.getState().goHome();
        break;
      case "vault":
        openKeychain();
        break;
      case "find":
        useFind.getState().show();
        break;
      case "font": {
        const st = useSettings.getState();
        if (a.delta === "reset") st.resetFont();
        else st.adjustFont(a.delta);
        break;
      }
    }
  };

  /** The Home tab's page (the kept-mounted module panels are rendered apart). */
  const page = () => {
    if (activeModule === "transfers") return <ForwardsPage hosts={stored} onSaveHost={saveForwardHost} connectHost={connectHost} />;
    if (activeModule === "keychain") return <KeychainPage hosts={stored} onEditHost={editHost} connectHost={connectHost} />;
    if (activeModule === "snippets") return <SnippetsPage />;
    if (activeModule === "knownhosts") return <KnownHostsPage />;
    // Always via the connect dialog: a stored host holds no password, and a
    // key may need a passphrase. Prefilled, so it is one click plus a secret.
    return (
      <HostsPage
        hosts={stored}
        selectedId={editing?.id ?? null}
        onConnect={(h) => setConnecting({ prefill: pick(h) })}
        onSftp={(h) => void openSftpFor(h)}
        onEdit={setEditing}
        onNewHost={() => setEditing(emptyHost())}
        onLocalShell={() => openLocal("", "local shell")}
        onQuickConnect={quickConnect}
      />
    );
  };

  /** A session tab: its terminal split tree, or its SFTP browser. */
  const session = () => {
    if (!IS_DESKTOP || !activeTab) return sftpView ? null : <SessionSurfacePlaceholder />;
    if (activeTab.kind === "sftp" && activeTab.connection) {
      return <SftpBrowser key={activeTab.id} connection={activeTab.connection} hosts={stored} onConnectHost={connectHost} />;
    }
    // Each tab owns a split tree; an unsplit tab is a tree with one leaf, so
    // there is no separate "single pane" path to keep in sync.
    return (
      <PaneTree
        key={activeTab.id}
        tabId={activeTab.id}
        connection={activeTab.connection ?? null}
        source={activeTab.source ?? null}
        onConnect={() => setConnecting({})}
        onCloseTab={() => {
          usePanes.getState().forget(activeTab.id);
          useSessions.getState().close(activeTab.id);
        }}
      />
    );
  };

  const keptVisible = home && (KEEP_MOUNTED as readonly string[]).includes(activeModule);

  return (
    <div
      data-testid="app-shell"
      className="relative grid h-full w-full overflow-hidden bg-chassis-900"
      style={{ gridTemplateRows: "1fr var(--status-h)" }}
    >
      <section className="flex min-h-0 min-w-0 flex-col overflow-hidden">
        {IS_DESKTOP && <SessionTabs onNew={() => setConnecting({})} />}
        {forwardFailures.length > 0 && (
          <div
            role="status"
            className="flex items-start gap-2 border-b-hairline border-warn-500 bg-warn-900
                       px-3 py-1 text-micro text-warn-500"
          >
            <span className="font-condensed uppercase text-eyebrow">forward not started</span>
            <span className="num min-w-0 flex-1 truncate">
              {forwardFailures.map((f) => `${f.name}: ${f.error ?? "unknown"}`).join(" · ")}
            </span>
            <button
              type="button"
              onClick={() => setForwardFailures([])}
              className="shrink-0 text-text-lo hover:text-text-hi"
              aria-label="Dismiss"
            >
              ×
            </button>
          </div>
        )}

        <div className="flex min-h-0 flex-1 overflow-hidden">
          {home && !zoomed && <Sidebar />}

          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {/* Module panels stay mounted once visited and are hidden, not
                unmounted, when you switch away: unmounting closed the database
                connection and threw away the query result every time you
                glanced at a terminal. Hidden panels pause their polling. */}
            {IS_DESKTOP &&
              KEEP_MOUNTED.map((m) =>
                visited.includes(m) ? (
                  <div key={m} className={home && activeModule === m ? "flex min-h-0 min-w-0 flex-1" : "hidden"}>
                    <PanelBoundary name={MODULES.find((x) => x.id === m)?.label ?? m}>
                      {m === "docker" && <DockerPanel active={home && activeModule === m} />}
                      {m === "databases" && <DatabasesPanel active={home && activeModule === m} />}
                      {m === "logs" && <LogsPanel active={home && activeModule === m} />}
                      {m === "kubernetes" && <KubernetesPanel active={home && activeModule === m} />}
                      {m === "api" && <ApiPanel active={home && activeModule === m} />}
                    </PanelBoundary>
                  </div>
                ) : null,
              )}
            {IS_DESKTOP && sftpVisited && (
              <div className={sftpView ? "flex min-h-0 min-w-0 flex-1" : "hidden"}>
                <PanelBoundary name="SFTP">
                  <SftpBrowser connection={null} open={sftpOpen} hosts={stored} onConnectHost={connectHost} />
                </PanelBoundary>
              </div>
            )}
            {home ? !keptVisible && page() : session()}
          </div>

          {home && editing && activeModule === "workspace" && (
            <HostEditor
              host={editing}
              onSave={(h) => void saveHost(h)}
              onSaveAndConnect={(h) =>
                void saveHost(h).then(() => setConnecting({ prefill: pick(h) }))
              }
              onCancel={() => setEditing(null)}
              {...(stored.some((s) => s.id === editing.id)
                ? { onDelete: () => void removeHost(editing.id) }
                : {})}
            />
          )}

          {activeTab && !zoomed && !inspectorCollapsed && IS_DESKTOP && (
            <Inspector connection={activeConnection} />
          )}
        </div>
      </section>

      <StatusRail onOpenVault={openKeychain} />

      <FindBar />

      {/* Above the connect dialog: a server asks while it waits. */}
      <AuthPrompt />

      {/* Mounted once and toggled, per §0.7's "must open in under 30ms. Mount it
          once, hidden... Do not mount on demand." */}
      <CommandPalette
        open={paletteOpen}
        hosts={stored}
        onClose={() => setPaletteOpen(false)}
        onAction={runPaletteAction}
      />

      {connecting && (
        <ConnectDialog
          {...(connecting.prefill ? { prefill: connecting.prefill } : {})}
          {...(connecting.sftp ? { defaultSftp: true } : {})}
          {...(connecting.resolve ? { forPane: true } : {})}
          onCancel={() => {
            connecting.resolve?.(null);
            setConnecting(null);
          }}
          onConnected={(c, alsoSftp, passwordRef) => {
            if (connecting.resolve) connecting.resolve(c);
            else if (alsoSftp) showInSftp(c);
            else openRemote(c, "shell");
            // A password typed (and remembered) for a saved host: keep its
            // vault reference on the host, so the next connect asks nothing.
            const saved = stored.find((h) => h.id === connecting.prefill?.id);
            const idn = saved?.identities.find((i) => i.name === c.identity) ?? saved?.identities[0];
            if (saved && idn && passwordRef && idn.password_ref !== passwordRef) {
              void saveHost({
                ...saved,
                identities: saved.identities.map((i) => (i.id === idn.id ? { ...i, password_ref: passwordRef } : i)),
              }).catch(() => undefined);
            }
            // Saved forwards flagged auto_start come up with the host. Fired
            // after the session is open, never awaited before it: the shell is
            // what was asked for, and a tunnel must not delay or block it.
            const hostId = connecting.prefill?.id;
            if (hostId && stored.some((h) => h.id === hostId)) {
              void forwardAutoStart(c.key, workspace || "default", hostId)
                .then((rs) => setForwardFailures(rs.filter((r) => !r.started)))
                .catch(() => undefined);
            }
            setConnecting(null);
          }}
        />
      )}

    </div>
  );
}

function useShellKeybindings(togglePalette: () => void) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Font zoom works anywhere, not only with the terminal focused — the
      // whole point is that it is reachable when you cannot read the screen.
      const zoom = isFontZoomKey(e);
      if (zoom) {
        const st = useSettings.getState();
        if (zoom === "in") st.adjustFont(1);
        else if (zoom === "out") st.adjustFont(-1);
        else st.resetFont();
        // Stop here: the terminal must not see it too. It used to handle zoom
        // itself as well, so each press inside a terminal changed size twice.
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      const s = useLayout.getState();
      // Escape leaves zoom — except from inside a terminal, where Escape is
      // vim's most-pressed key and must not also unzoom the pane every time.
      // From there, the zoom chord toggles it back.
      if (e.key === "Escape" && s.zoomed && !inTerminal(e.target)) {
        s.toggleZoom();
        e.preventDefault();
        return;
      }
      // Ctrl+Shift on Linux/Windows, ⌘ on macOS — see `isAppChord` for why
      // plain Ctrl cannot be used: Ctrl+K, Ctrl+B and Ctrl+I are the shell's.
      if (isAppChord(e, CHORD.palette)) togglePalette();
      else if (isAppChord(e, CHORD.tree)) s.toggleTree();
      else if (isAppChord(e, CHORD.inspector)) s.toggleInspector();
      else if (isAppChord(e, CHORD.zoom)) s.toggleZoom();
      else return;

      // stopPropagation as well: a focused terminal would otherwise also
      // receive Ctrl+Shift+K and send 0x0B (kill-line) to the shell.
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [togglePalette]);
}

