import { sshConnections, type ConnectionInfo } from "./remote";
import type { StoredHost, StoredIdentity } from "./workspace";

/**
 * Matching live connections to saved hosts.
 *
 * A connection records address, port, user and identity name, not which saved
 * host opened it. Two saved hosts can describe the same login, and one of
 * them can be read-only. So the rules here lean towards safety:
 *
 *   - a connection is reused for a host only if no other saved host claims
 *     it with a different read-only setting, so a read-only host is never
 *     handed a connection opened as a writable one (or the reverse);
 *   - a connection counts as read-only if any saved identity claiming it is.
 */

/** The identity of `h` that this connection is logged in as, if any. */
export function claimedBy(h: StoredHost, c: ConnectionInfo): StoredIdentity | undefined {
  if (h.address !== c.host || h.port !== c.port) return undefined;
  // An identity with no user logs in as the default user, whatever that was.
  return h.identities.find((i) => i.name === c.identity && (i.user === "" || i.user === c.user));
}

/** The first saved host that claims this connection, for its name and OS. */
export function savedHostFor(c: ConnectionInfo, hosts: readonly StoredHost[]): StoredHost | undefined {
  return hosts.find((h) => claimedBy(h, c) !== undefined);
}

/** Read-only if any saved identity claiming the connection is read-only. */
export function isReadOnly(c: ConnectionInfo, hosts: readonly StoredHost[]): boolean {
  return hosts.some((h) => claimedBy(h, c)?.read_only === true);
}

/**
 * An open connection to `h` that is safe to reuse (§8.1: a channel instead of
 * a handshake), or null to go through the connect dialog.
 */
export async function openConnectionOf(h: StoredHost, hosts: readonly StoredHost[]): Promise<ConnectionInfo | null> {
  return reusable(h, hosts, await sshConnections().catch(() => [] as ConnectionInfo[]));
}

/** The rule behind `openConnectionOf`, over a given list of open connections. */
export function reusable(h: StoredHost, hosts: readonly StoredHost[], open: readonly ConnectionInfo[]): ConnectionInfo | null {
  return (
    open.find((c) => {
      const mine = claimedBy(h, c);
      if (!mine) return false;
      const ro = mine.read_only === true;
      return hosts.every((o) => {
        if (o.id === h.id) return true;
        const theirs = claimedBy(o, c);
        return !theirs || (theirs.read_only === true) === ro;
      });
    }) ?? null
  );
}
