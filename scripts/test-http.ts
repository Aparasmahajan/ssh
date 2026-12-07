/**
 * API module text helpers: cURL in and out, the line diff, variables.
 * `npm run test:http`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  diffLines,
  effectiveVars,
  foldDiff,
  fromCurl,
  isCurl,
  jsonLine,
  missingVars,
  shellWords,
  slug,
  toCurl,
  type ApiRequest,
} from "../src/lib/httpText.ts";

test("shell words follow sh quoting", () => {
  assert.deepEqual(shellWords(`curl 'a b' "c \\"d\\"" e\\ f \\\n  --x`), ["curl", "a b", 'c "d"', "e f", "--x"]);
  assert.deepEqual(shellWords(`x $'line\\nnext\\'s'`), ["x", "line\nnext's"]);
  assert.deepEqual(shellWords(`a ''`), ["a", ""]);
  assert.throws(() => shellWords(`curl 'open`));
});

test("a browser's Copy as cURL becomes an editable request", () => {
  const r = fromCurl(`curl 'https://api.example.com/v1/items?limit=50&q=a%20b' \\
    -H 'accept: application/json' \\
    -H 'authorization: Bearer xyz' \\
    -H 'content-type: application/json' \\
    --data-raw '{"name":"widget"}' \\
    --compressed`);
  assert.equal(r.method, "POST", "a body implies POST");
  assert.equal(r.url, "https://api.example.com/v1/items");
  assert.deepEqual(r.params, [{ name: "limit", value: "50" }, { name: "q", value: "a b" }]);
  assert.equal(r.body_kind, "json");
  assert.equal(r.body, '{"name":"widget"}');
  assert.deepEqual(
    r.headers?.map((h) => h.name),
    ["accept", "authorization"],
    "the JSON content-type is implied by the body kind",
  );

  const form = fromCurl(`curl -X PUT https://x.test/f -d 'a=1&b=two+words' --data-urlencode 'c=x&y' -u ada:pw -k`);
  assert.equal(form.method, "PUT");
  assert.equal(form.body_kind, "form");
  assert.deepEqual(form.form, [{ name: "a", value: "1" }, { name: "b", value: "two words" }, { name: "c", value: "x&y" }]);
  assert.deepEqual(form.auth, { kind: "basic", user: "ada", password: "pw" });
  assert.equal(form.tls, "no-verify");

  const get = fromCurl(`curl -G https://x.test/s -d q=1 --request=GET`);
  assert.equal(get.method, "GET");
  assert.deepEqual(get.params, [{ name: "q", value: "1" }]);
  assert.equal(fromCurl(`curl -I https://x.test`).method, "HEAD");
  assert.equal(fromCurl(`curl -XDELETE https://x.test/1`).method, "DELETE");
  assert.throws(() => fromCurl(`curl -d @body.json https://x.test`), /file/);
  assert.throws(() => fromCurl(`curl -H 'a: b'`), /no URL/);
  assert.ok(isCurl("  curl https://x"));
  assert.ok(!isCurl("https://curl.se"));
});

test("toCurl round-trips through fromCurl", () => {
  const r: ApiRequest = {
    id: "x",
    name: "x",
    method: "PATCH",
    url: "{{base}}/items/7",
    params: [{ name: "dry run", value: "yes&no" }, { name: "off", value: "1", enabled: false }],
    headers: [{ name: "X-Note", value: "it's fine" }],
    body_kind: "json",
    body: '{"a":1}',
    auth: { kind: "bearer", token: "{{token}}" },
    tls: "no-verify",
  };
  const curl = toCurl(r);
  assert.ok(curl.includes(`'{{base}}/items/7?dry%20run=yes%26no'`), curl);
  assert.ok(curl.includes(`-H 'Authorization: Bearer {{token}}'`), "variables are not expanded");
  assert.ok(!curl.includes("off=1"));
  const back = fromCurl(curl);
  assert.equal(back.method, "PATCH");
  assert.equal(back.body, '{"a":1}');
  assert.equal(back.tls, "no-verify");
  assert.ok(back.headers?.some((h) => h.name === "X-Note" && h.value === "it's fine"));
  assert.equal(toCurl({ id: "g", name: "g", method: "GET", url: "https://x" }), "curl 'https://x' -L");
});

test("variables: environment wins, missing ones are listed", () => {
  const c = {
    id: "c",
    name: "c",
    variables: { base: "https://prod", token: "vault:t" },
    environments: { staging: { base: "https://staging" } },
    requests: [],
  };
  assert.deepEqual(effectiveVars(c, "staging"), { base: "https://staging", token: "vault:t" });
  assert.deepEqual(effectiveVars(c, null), c.variables);
  const r: ApiRequest = {
    id: "r",
    name: "r",
    method: "GET",
    url: "{{base}}/{{ path }}",
    headers: [{ name: "X", value: "{{gone}}", enabled: false }, { name: "Y", value: "{{user}}" }],
  };
  assert.deepEqual(missingVars(r, effectiveVars(c, null)), ["path", "user"]);
  assert.equal(slug("List invoices!", []), "list-invoices");
  assert.equal(slug("List invoices", ["list-invoices", "list-invoices-2"]), "list-invoices-3");
  assert.equal(slug("***", []), "request");
});

function apply(a: string, ops: ReturnType<typeof diffLines>["ops"]): string {
  void a;
  return ops.filter((o) => o.kind !== "del").map((o) => o.text).join("\n");
}

test("the diff is minimal and reconstructs the new text", () => {
  const a = ["{", '  "id": 1,', '  "name": "a",', '  "tags": [', '    "x"', "  ]", "}"].join("\n");
  const b = ["{", '  "id": 1,', '  "name": "b",', '  "tags": [', '    "x",', '    "y"', "  ]", "}"].join("\n");
  const d = diffLines(a, b);
  assert.equal(d.tooLarge, false);
  assert.equal(d.removed, 2);
  assert.equal(d.added, 3);
  assert.equal(apply(a, d.ops), b);
  assert.equal(d.ops.filter((o) => o.kind !== "add").map((o) => o.text).join("\n"), a);

  // Random edits: the diff always rebuilds both sides, and never beats a
  // trivially correct bound.
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let t = 0; t < 300; t++) {
    const left = Array.from({ length: Math.floor(rnd() * 30) }, () => String.fromCharCode(97 + Math.floor(rnd() * 4)));
    const right = left.flatMap((l) => (rnd() < 0.2 ? [] : rnd() < 0.2 ? [l, "n"] : [l]));
    const d2 = diffLines(left.join("\n"), right.join("\n"));
    assert.equal(apply("", d2.ops), right.join("\n"));
    assert.equal(d2.ops.filter((o) => o.kind !== "add").map((o) => o.text).join("\n"), left.join("\n"));
    // Minimal: edits = n + m - 2·LCS, checked against a DP reference.
    const A = left.join("\n").split("\n");
    const B = right.join("\n").split("\n");
    const L = Array.from({ length: A.length + 1 }, () => new Array<number>(B.length + 1).fill(0));
    for (let i = 1; i <= A.length; i++)
      for (let j = 1; j <= B.length; j++)
        L[i]![j] = A[i - 1] === B[j - 1] ? L[i - 1]![j - 1]! + 1 : Math.max(L[i - 1]![j]!, L[i]![j - 1]!);
    assert.equal(d2.added + d2.removed, A.length + B.length - 2 * L[A.length]![B.length]!);
    // (An empty list joins to "", which splits back into one line.)
    assert.ok(d2.added + d2.removed <= Math.max(1, left.length) + Math.max(1, right.length));
  }

  const same = diffLines("x\ny", "x\ny");
  assert.equal(same.added + same.removed, 0);
  const big = diffLines(Array.from({ length: 5000 }, (_, i) => `a${i}`).join("\n"), Array.from({ length: 5000 }, (_, i) => `b${i}`).join("\n"), 1000);
  assert.equal(big.tooLarge, true, "unrelated inputs stop at the edit budget");
});

test("folding keeps context around changes", () => {
  const a = Array.from({ length: 20 }, (_, i) => `l${i}`);
  const b = [...a];
  b[10] = "changed";
  const rows = foldDiff(diffLines(a.join("\n"), b.join("\n")).ops, 2);
  assert.deepEqual(
    rows.map((r) => (r.kind === "gap" ? `gap${r.hidden}` : r.kind)),
    ["gap8", "eq", "eq", "del", "add", "eq", "eq", "gap7"],
  );
});

test("json lines are tokenised for colour", () => {
  assert.deepEqual(
    jsonLine(`  "k\\"ey": [1.5e3, "v", true, null],`).map((t) => t.t),
    ["ws", "key", "punct", "ws", "punct", "num", "punct", "ws", "str", "punct", "ws", "lit", "punct", "ws", "lit", "punct", "punct"],
  );
});
