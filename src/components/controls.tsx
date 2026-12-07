import type { ReactNode } from "react";

/**
 * Form pieces shared by the host panel and the connect dialog: a switch, and
 * a yes/no option row whose fields appear only while it is on. That is the
 * rule for every extra setting: ask yes or no first, show the details after.
 */

export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors duration-hover ${on ? "bg-accent-500" : "bg-bezel-500"}`}
    >
      <span className={`absolute top-[2px] h-4 w-4 rounded-full bg-text-hi transition-[left] duration-hover ${on ? "left-[18px]" : "left-[2px]"}`} />
    </button>
  );
}

/** A yes/no option. Its fields, if any, appear only while it is on. */
export function Toggle({
  label,
  hint,
  on,
  onChange,
  children,
}: {
  label: string;
  hint?: ReactNode;
  on: boolean;
  onChange: (v: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 border-t-hairline border-bezel-500 pt-2 first:border-t-0 first:pt-0">
      <div className="flex items-center gap-3">
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-small text-text-hi">{label}</span>
          {hint && <span className="text-micro text-text-lo">{hint}</span>}
        </span>
        <Switch on={on} onChange={onChange} label={label} />
      </div>
      {on && children && <div className="flex flex-col gap-2">{children}</div>}
    </div>
  );
}
