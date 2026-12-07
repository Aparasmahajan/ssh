import type { ReactNode } from "react";
import { MODULES, useLayout, type ModuleId } from "@/state/layout";
import { useSessions } from "@/state/sessions";
import { CHORD, chordHint } from "@/lib/platform";
import { IconApi, IconDatabase, IconDocker, IconKey, IconKube, IconLogs, IconMenu, IconServer, IconShield, IconSnippet, IconTunnel } from "./icons";

/**
 * The Home tab's navigation, in Termius's order: Hosts, Keychain, Port
 * Forwarding, Snippets, Known Hosts, Logs; then "Extras" (Docker,
 * Kubernetes, Databases, API Client). Collapses to icons
 * (the menu button, or the tree chord) for more room.
 *
 * Picking a page also returns to the Home tab, so the sidebar is the one
 * place to go anywhere that is not a running session.
 */
const ICONS: Record<ModuleId, ReactNode> = {
  workspace: <IconServer />,
  keychain: <IconKey />,
  transfers: <IconTunnel />,
  snippets: <IconSnippet />,
  knownhosts: <IconShield />,
  logs: <IconLogs />,
  docker: <IconDocker />,
  kubernetes: <IconKube />,
  databases: <IconDatabase />,
  api: <IconApi />,
};

export function Sidebar() {
  const activeModule = useLayout((s) => s.activeModule);
  const setActiveModule = useLayout((s) => s.setActiveModule);
  const collapsed = useLayout((s) => s.treeCollapsed);
  const toggle = useLayout((s) => s.toggleTree);
  const goHome = useSessions((s) => s.goHome);

  const go = (id: ModuleId) => {
    setActiveModule(id);
    goHome();
  };
  const main = MODULES.filter((m) => !m.extra);
  const extras = MODULES.filter((m) => m.extra);

  return (
    <nav
      aria-label="Pages"
      data-testid="sidebar"
      className={`flex shrink-0 flex-col gap-1 bg-chassis-800 px-2 py-3 transition-[width] duration-panel ${collapsed ? "w-[60px]" : "w-[228px]"}`}
    >
      <button
        type="button"
        onClick={toggle}
        aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
        title={`${collapsed ? "Expand" : "Collapse"} sidebar (${chordHint(CHORD.tree)})`}
        className="mb-1 flex h-8 w-10 items-center justify-center rounded text-text-lo transition-colors duration-hover hover:bg-chassis-700 hover:text-text-hi"
      >
        <IconMenu />
      </button>
      {main.map((m) => (
        <Item key={m.id} icon={ICONS[m.id]} label={m.label} active={activeModule === m.id} collapsed={collapsed} onClick={() => go(m.id)} />
      ))}

      {collapsed ? (
        <div className="mx-2 my-2 h-px bg-bezel-500" aria-hidden />
      ) : (
        <div className="mt-5 mb-1 px-3 text-micro font-medium text-text-lo">Extras</div>
      )}
      {extras.map((m) => (
        <Item key={m.id} icon={ICONS[m.id]} label={m.label} active={activeModule === m.id} collapsed={collapsed} onClick={() => go(m.id)} />
      ))}
    </nav>
  );
}

function Item({ icon, label, active, collapsed, onClick }: { icon: ReactNode; label: string; active: boolean; collapsed: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      aria-label={label}
      title={collapsed ? label : undefined}
      className={`flex h-10 items-center gap-3 rounded px-3 text-left text-base font-medium transition-colors duration-hover
        ${collapsed ? "w-11 justify-center px-0" : ""}
        ${active ? "bg-chassis-700 text-text-hi" : "text-text-mid hover:bg-chassis-700 hover:text-text-hi"}`}
    >
      <span className={active ? "text-text-hi" : ""}>{icon}</span>
      {!collapsed && <span className="truncate">{label}</span>}
    </button>
  );
}
