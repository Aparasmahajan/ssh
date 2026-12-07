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
