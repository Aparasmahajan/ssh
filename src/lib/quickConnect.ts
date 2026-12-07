/**
 * Quick connect: what the Hosts search box accepts besides a filter.
 *
 *   user@host            user@host:2222        user@[fe80::1]:2222
 *   ssh user@host        ssh -p 2222 user@host ssh user@host -p 2222
 *
 * A bare word is a filter, not a host: "prod" should narrow the cards, not
 * try to connect to a machine called prod. A user is required for the same
 * reason (and because the connect dialog needs one).
 */
export interface QuickTarget {
  user: string;
  address: string;
  port: number;
}

export function parseQuickConnect(input: string): QuickTarget | null {
  let words = input.trim().split(/\s+/).filter(Boolean);
  if (words[0] === "ssh") words = words.slice(1);
  let port: number | null = null;
  const rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? "";
    if (w === "-p") {
      const p = Number(words[i + 1]);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
      port = p;
      i++;
    } else if (w.startsWith("-")) {
      return null; // other ssh flags: not something this box should guess at
    } else {
      rest.push(w);
    }
  }
  if (rest.length !== 1) return null;
  const target = rest[0] ?? "";
  const at = target.lastIndexOf("@");
  if (at <= 0) return null;
  const user = target.slice(0, at);
  let host = target.slice(at + 1);
  // [v6]:port, v4-or-name:port; a bare v6 address has several colons and no port.
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(host);
  if (v6) {
    host = v6[1] ?? "";
    if (v6[2]) port ??= Number(v6[2]);
  } else {
    const m = /^([^:]+):(\d+)$/.exec(host);
    if (m) {
      host = m[1] ?? "";
      port ??= Number(m[2]);
    }
  }
  if (!host || /[\s/@]/.test(user + host)) return null;
  const p = port ?? 22;
  if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  return { user, address: host, port: p };
}
