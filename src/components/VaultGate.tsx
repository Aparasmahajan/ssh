import { useState } from "react";
import { vaultCreate, vaultUnlock, type VaultStatus } from "@/lib/vault";

/**
 * What stands between a typed password and the vault: create the vault if
 * there is none, unlock it if it is locked, nothing once it is open. Used
 * where a password is about to be saved (host panel, connect dialog).
 *
 * With keychain auto-unlock on, this shows once per machine: after the first
 * unlock the vault opens by itself (crate::keychain).
 */
export function VaultGate({ status, onReady }: { status: VaultStatus | null; onReady: (s: VaultStatus) => void }) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status || status.unlocked) return null;
  const creating = !status.exists;

  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = creating ? await vaultCreate(pw) : await vaultUnlock(pw);
      setPw("");
      onReady(s);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded border-hairline border-accent-500 p-3">
      <p className="text-micro text-text-mid">
        {creating
          ? "Passwords are kept in an encrypted vault. Choose a master password for it (8+ characters). It is the only way to open the vault on another PC; on this one it unlocks by itself."
          : "Unlock the vault once to save this password. After that it opens by itself on this PC."}
      </p>
      <div className="flex gap-2">
        <input
          type="password"
          value={pw}
          autoComplete="off"
          placeholder={creating ? "New master password" : "Master password"}
          aria-label={creating ? "New master password" : "Master password"}
          onChange={(e) => setPw(e.target.value)}
          onKeyDown={(e) => {
            // Inside a form: Enter must unlock, not submit the form around it.
            if (e.key === "Enter") {
              e.preventDefault();
              if (pw) void go();
            }
          }}
          className="h-9 min-w-0 flex-1 rounded border-hairline border-field-500 bg-chassis-800 px-3 text-small text-text-hi placeholder:text-text-lo focus:border-accent-500 focus:outline-none"
        />
        <button
          type="button"
          disabled={!pw || busy || (creating && pw.length < 8)}
          onClick={() => void go()}
          className="h-9 shrink-0 rounded bg-accent-500 px-4 text-small font-medium text-text-hi disabled:cursor-not-allowed disabled:opacity-40"
        >
          {creating ? "Create vault" : "Unlock"}
        </button>
      </div>
      {error && <p className="text-micro text-red-500">{error}</p>}
    </div>
  );
}
