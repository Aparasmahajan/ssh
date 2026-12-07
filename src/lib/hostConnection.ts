import { sshConnections, type ConnectionInfo } from "./remote";
import type { StoredHost } from "./workspace";

/**
 * An open connection to a saved host, if there is one: same address and port,
 * logged in as one of the host's identities. §8.1: reuse the transport instead
 * of a new handshake.
 */
export async function openConnectionOf(h: StoredHost): Promise<ConnectionInfo | null> {
  const open = await sshConnections().catch(() => [] as ConnectionInfo[]);
  const names = h.identities.map((i) => i.name);
  return open.find((c) => c.host === h.address && c.port === h.port && names.includes(c.identity)) ?? null;
}
