/**
 * Hosts page logic tests. `npm run test:hosts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQuickConnect } from "../src/lib/quickConnect.ts";

test("user@host forms connect", () => {
  assert.deepEqual(parseQuickConnect("root@10.0.0.5"), { user: "root", address: "10.0.0.5", port: 22 });
  assert.deepEqual(parseQuickConnect(" deploy@web-1.example.com:2222 "), { user: "deploy", address: "web-1.example.com", port: 2222 });
  assert.deepEqual(parseQuickConnect("me@[fe80::1]:2200"), { user: "me", address: "fe80::1", port: 2200 });
  assert.deepEqual(parseQuickConnect("me@fe80::1"), { user: "me", address: "fe80::1", port: 22 });
});

test("ssh command forms connect", () => {
  assert.deepEqual(parseQuickConnect("ssh root@box"), { user: "root", address: "box", port: 22 });
  assert.deepEqual(parseQuickConnect("ssh -p 2222 root@box"), { user: "root", address: "box", port: 2222 });
  assert.deepEqual(parseQuickConnect("ssh root@box -p 2222"), { user: "root", address: "box", port: 2222 });
  // -p wins over :port, as with ssh's own precedence for an explicit flag.
  assert.deepEqual(parseQuickConnect("ssh -p 2 root@box:3"), { user: "root", address: "box", port: 2 });
});

test("filters and nonsense do not", () => {
  for (const s of ["", "prod", "web-1", "@box", "root@", "ssh", "ssh -i key root@box", "a@b c@d", "root@box:0", "root@box:70000", "ssh -p x root@box", "a b@c"]) {
    assert.equal(parseQuickConnect(s), null, s);
  }
});

/* ---- Matching live connections to saved hosts (src/lib/hostConnection.ts) ---- */

import { claimedBy, isReadOnly, reusable, savedHostFor } from "../src/lib/hostConnection.ts";
import type { StoredHost } from "../src/lib/workspace.ts";
import type { ConnectionInfo } from "../src/lib/remote.ts";

const host = (id: string, idn: { name?: string; user?: string; read_only?: boolean }, address = "10.0.0.5", port = 22): StoredHost => ({
  id,
  name: id,
  address,
  port,
  os: "",
  environment: "dev",
  tags: [],
  identities: [
    {
      id: `${id}-i`,
      name: idn.name ?? "default",
      user: idn.user ?? "deploy",
      key_path: null,
      password_ref: null,
      passphrase_ref: null,
      read_only: idn.read_only ?? false,
    },
  ],
  forwards: [],
  jump_host: null,
});
const conn = (over: Partial<ConnectionInfo> = {}): ConnectionInfo => ({ key: "k", host: "10.0.0.5", port: 22, user: "deploy", identity: "default", ...over });

test("a connection is claimed only by the same address, port, identity and user", () => {
  const h = host("web", {});
  assert.ok(claimedBy(h, conn()));
  assert.equal(claimedBy(h, conn({ port: 2222 })), undefined);
  assert.equal(claimedBy(h, conn({ host: "10.0.0.6" })), undefined);
  assert.equal(claimedBy(h, conn({ identity: "admin" })), undefined);
  assert.equal(claimedBy(h, conn({ user: "root" })), undefined, "same identity name, different login");
  // An identity with no user logs in as whatever the default user was.
  assert.ok(claimedBy(host("web", { user: "" }), conn({ user: "root" })));
});

test("a read-only flag is never lost when two saved hosts describe one login", () => {
  const rw = host("rw", {});
  const ro = host("ro", { read_only: true });
  // Whichever is listed first, the connection reads as read-only.
  assert.equal(isReadOnly(conn(), [rw, ro]), true);
  assert.equal(isReadOnly(conn(), [ro, rw]), true);
  assert.equal(isReadOnly(conn(), [rw]), false);
  assert.equal(savedHostFor(conn(), [rw, ro])?.id, "rw");
  assert.equal(savedHostFor(conn({ port: 1 }), [rw, ro]), undefined);
});

test("a connection is reused only when no saved host disagrees about read-only", () => {
  const rw = host("rw", {});
  const ro = host("ro", { read_only: true });
  const other = host("other", { name: "admin" });
  const c = conn();
  assert.equal(reusable(rw, [rw, other], [c]), c, "only one host claims it");
  assert.equal(reusable(rw, [rw, ro], [c]), null, "a read-only twin: go through the dialog");
  assert.equal(reusable(ro, [rw, ro], [c]), null, "and the other way round");
  assert.equal(reusable(ro, [ro, host("ro2", { read_only: true })], [c]), c, "twins that agree are fine");
  assert.equal(reusable(rw, [rw], []), null, "nothing open");
  const c2 = conn({ key: "k2", identity: "admin" });
  assert.equal(reusable(other, [rw, ro, other], [c, c2]), c2, "picks the connection that is its own");
});
