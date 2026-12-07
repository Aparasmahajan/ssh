import { useEffect, useState, type ReactNode, type Ref } from "react";
import { IconPanelClose, IconSearch, IconTrash } from "./icons";

/**
 * The pieces every Home page is built from, so Keychain, Port Forwarding,
 * Snippets and Known Hosts read like the Hosts page: a search box, a toolbar,
 * sections of cards, and an editor that opens as a panel on the right.
 */

export function Page({ children }: { children: ReactNode }) {
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-chassis-900">{children}</div>;
}

export function SearchBar({
  value,
  onChange,
  placeholder,
  inputRef,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <div className="shrink-0 px-6 pt-5">
      <label className="flex h-11 items-center gap-3 rounded border-hairline border-transparent bg-chassis-700 px-4 transition-colors duration-hover focus-within:border-accent-500">
        <span className="text-text-lo">
          <IconSearch />
        </span>
        <input
          ref={inputRef}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && onChange("")}
          placeholder={placeholder}
          spellCheck={false}
          aria-label={placeholder}
          className="h-full min-w-0 flex-1 bg-transparent text-base text-text-hi placeholder:text-text-mid focus:outline-none"
        />
      </label>
    </div>
  );
}

export function Toolbar({ children }: { children: ReactNode }) {
  return <div className="flex shrink-0 flex-wrap items-center gap-2 px-6 py-3">{children}</div>;
}

export function ToolbarButton({
  onClick,
  primary,
  disabled,
  title,
  children,
}: {
  onClick: () => void;
  primary?: boolean;
  disabled?: boolean;
  title?: string | undefined;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`flex h-10 items-center gap-2 rounded px-4 text-base font-medium transition-colors duration-hover disabled:cursor-not-allowed disabled:opacity-40
        ${primary ? "bg-chassis-700 text-text-hi hover:bg-field-500" : "text-text-hi hover:bg-chassis-800"}`}
    >
      {children}
    </button>
  );
}

/** The scrolling body under the toolbar. */
export function Body({ children }: { children: ReactNode }) {
  return <div className="min-h-0 flex-1 overflow-auto px-6 pb-6">{children}</div>;
}

export function Section({ title, count, aside, children }: { title: string; count?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="mb-6">
      <div className="mb-3 flex items-baseline gap-2">
        <h2 className="text-large font-semibold text-text-hi">{title}</h2>
        {count !== undefined && <span className="num text-micro text-text-lo">{count}</span>}
        {aside && <span className="ml-auto flex items-center gap-2">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

export function CardGrid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-3">{children}</div>;
}

/**
 * A card like a host card: a coloured tile, a title, a line under it, and
 * actions that appear on hover. The whole card is a button.
 */
export function ItemCard({
  tile,
  tileColor,
  title,
  sub,
  badge,
  selected,
  onClick,
  label,
  actions,
}: {
  tile: ReactNode;
  tileColor: string;
  title: ReactNode;
  sub?: ReactNode;
  /** Always visible, right-aligned (a status). */
  badge?: ReactNode;
  selected?: boolean;
  onClick: () => void;
  label: string;
  /** Shown on hover / focus. */
  actions?: ReactNode;
}) {
  return (
    <div
      className={`group relative flex h-[72px] items-center gap-4 rounded border-2 bg-chassis-800 pl-3 pr-2 transition-colors duration-hover hover:bg-chassis-700
        ${selected ? "border-accent-500" : "border-transparent"}`}
    >
      <button type="button" onClick={onClick} aria-label={label} title={label} className="absolute inset-0 rounded" />
      <span className="pointer-events-none flex h-12 w-12 shrink-0 items-center justify-center rounded text-text-hi" style={{ background: tileColor }}>
        {tile}
      </span>
      <span className="pointer-events-none flex min-w-0 flex-1 flex-col">
        <span className="truncate text-base font-semibold text-text-hi">{title}</span>
        {sub !== undefined && <span className="flex min-w-0 items-center gap-2 truncate text-small text-text-lo">{sub}</span>}
      </span>
      {badge && <span className="pointer-events-none shrink-0 group-hover:hidden group-focus-within:hidden">{badge}</span>}
      {actions && (
        <span className="relative hidden gap-1 group-hover:flex group-focus-within:flex">{actions}</span>
      )}
    </div>
  );
}

export function CardAction({ label, onClick, danger, children }: { label: string; onClick: () => void; danger?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={`flex h-8 w-8 items-center justify-center rounded text-text-mid transition-colors duration-hover hover:bg-chassis-900 ${danger ? "hover:text-red-500" : "hover:text-accent-500"}`}
    >
      {children}
    </button>
  );
}

export function EmptyState({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded border-hairline border-dashed border-bezel-500 px-6 py-10 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded bg-chassis-800 text-text-mid">{icon}</span>
      <p className="text-base font-medium text-text-hi">{title}</p>
      {children && <div className="max-w-[460px] text-small text-text-mid">{children}</div>}
      {action && <div className="mt-1 flex gap-2">{action}</div>}
    </div>
  );
}

export function PrimaryButton({ onClick, disabled, children, type = "button" }: { onClick?: () => void; disabled?: boolean; children: ReactNode; type?: "button" | "submit" }) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className="h-11 w-full min-w-0 rounded bg-accent-500 px-4 text-base font-medium text-text-hi transition-colors duration-hover hover:brightness-110 disabled:cursor-not-allowed disabled:bg-rail-600 disabled:text-text-lo"
    >
      {children}
    </button>
  );
}

export function SecondaryButton({ onClick, disabled, children }: { onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="h-11 w-full min-w-0 rounded bg-chassis-700 px-4 text-base font-medium text-text-hi transition-colors duration-hover hover:bg-field-500 disabled:cursor-not-allowed disabled:opacity-40"
    >
      {children}
    </button>
  );
}

/** The editor beside the cards, like the host panel. Escape closes it. */
export function SidePanel({
  title,
  onClose,
  children,
  footer,
  error,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  error?: string | null | undefined;
}) {
  return (
    <aside
      aria-label={title}
      className="flex w-[400px] shrink-0 flex-col border-l-hairline border-chrome-950 bg-chassis-900"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="flex h-14 shrink-0 items-center gap-2 bg-chassis-800 px-4">
        <h2 className="truncate text-large font-semibold text-text-hi">{title}</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel (Esc)"
          title="Close (Esc)"
          className="ml-auto flex h-8 w-8 items-center justify-center rounded text-text-lo transition-colors duration-hover hover:bg-chassis-700 hover:text-text-hi"
        >
          <IconPanelClose />
        </button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">{children}</div>
      {error && <p className="num shrink-0 whitespace-pre-wrap break-words px-4 pt-3 text-small text-red-500">{error}</p>}
      {footer && <footer className="flex shrink-0 gap-2 border-t-hairline border-bezel-500 p-4">{footer}</footer>}
    </aside>
  );
}

export function PanelCard({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 rounded bg-chassis-800 p-4">
      {title && <h3 className="text-base font-semibold text-text-hi">{title}</h3>}
      {children}
    </section>
  );
}

export function TextField({
  value,
  onChange,
  placeholder,
  label,
  type = "text",
  width,
  invalid,
  autoFocus,
  mono,
  inputRef,
  onEnter,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  label?: string;
  type?: "text" | "password";
  width?: string;
  invalid?: boolean;
  autoFocus?: boolean;
  mono?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  onEnter?: () => void;
}) {
  return (
    <input
      ref={inputRef}
      type={type}
      value={value}
      autoFocus={autoFocus}
      spellCheck={false}
      autoComplete="off"
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && onEnter) {
          e.preventDefault();
          onEnter();
        }
      }}
      placeholder={placeholder}
      aria-label={label ?? placeholder}
      aria-invalid={invalid}
      className={`${width ?? "w-full min-w-0"} h-11 rounded border-hairline bg-chassis-800 px-3 text-base text-text-hi placeholder:text-text-lo transition-colors duration-hover focus:border-accent-500 focus:outline-none
        ${mono ? "num" : ""} ${invalid ? "border-red-500" : "border-field-500"}`}
    />
  );
}

/** A label above a field, for forms where the placeholder is not enough. */
export function Labelled({ label, hint, grow, children }: { label: string; hint?: ReactNode; grow?: boolean; children: ReactNode }) {
  return (
    <div className={`flex flex-col gap-1 ${grow ? "min-w-0 flex-1" : ""}`}>
      <span className="text-micro font-medium text-text-mid">{label}</span>
      {children}
      {hint && <span className="text-micro text-text-lo">{hint}</span>}
    </div>
  );
}

/** A row of facts in a panel: label on the left, value on the right. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline gap-3 text-small">
      <span className="w-24 shrink-0 text-text-lo">{label}</span>
      <span className="num min-w-0 flex-1 break-all text-text-hi">{children}</span>
    </div>
  );
}

/** Two clicks within 3 s: one stray click must not delete anything. */
export function DeleteButton({ label, onDelete, disabled }: { label: string; onDelete: () => void; disabled?: boolean }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => {
        if (!armed) return setArmed(true);
        setArmed(false);
        onDelete();
      }}
      className={`flex h-9 items-center justify-center gap-2 rounded text-small transition-colors duration-hover disabled:opacity-40 ${armed ? "bg-red-500 text-chassis-900" : "text-text-lo hover:bg-chassis-800 hover:text-red-500"}`}
    >
      <IconTrash size={14} />
      {armed ? "Click again to confirm" : label}
    </button>
  );
}

/** A small status pill: running, locked, encrypted. */
export function Pill({ tone, children }: { tone: "live" | "idle" | "warn" | "bad"; children: ReactNode }) {
  const c = {
    live: "text-cyan-400",
    idle: "text-text-lo",
    warn: "text-warn-500",
    bad: "text-red-500",
  }[tone];
  const dot = { live: "bg-cyan-400", idle: "bg-text-lo", warn: "bg-warn-500", bad: "bg-red-500" }[tone];
  return (
    <span className={`num flex items-center gap-1 whitespace-nowrap text-micro ${c}`}>
      <span aria-hidden className={`h-[6px] w-[6px] rounded-full ${dot}`} />
      {children}
    </span>
  );
}
