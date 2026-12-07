/**
 * Find-in-page matching tests. `npm run test:find`.
 *
 * `matchText` is the pure core of lib/find.ts: text pieces (one per DOM text
 * node, tagged with their block) in, (piece, offset) matches out. The DOM
 * walk around it is checked in the app.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { matchText, type Piece } from "../src/lib/find.ts";

const p = (text: string, block = 0): Piece => ({ text, block });

test("finds every non-overlapping match, case-folded by default", () => {
  const m = matchText([p("Error: error ERROR")], "error", false);
  assert.deepEqual(
    m.map((x) => x.start[1]),
    [0, 7, 13],
  );
  assert.equal(matchText([p("Error: error ERROR")], "error", true).length, 1);
  assert.equal(matchText([p("aaaa")], "aa", false).length, 2, "non-overlapping, like a browser");
});

test("a match can span inline pieces of one block", () => {
  // A log row rendered as text + <mark> + text: three text nodes, one block.
  const pieces = [p("worker-7 req "), p("status=500"), p(" took 3ms")];
  const [m] = matchText(pieces, "req status", false);
  assert.ok(m);
  assert.deepEqual(m.start, [0, 9]);
  assert.deepEqual(m.end, [1, 6]);
});

test("a match never joins two blocks", () => {
  // The end of one row and the start of the next are not one string.
  const pieces = [p("connection", 0), p("refused", 1)];
  assert.equal(matchText(pieces, "connectionrefused", false).length, 0);
  assert.equal(matchText(pieces, "connection refused", false).length, 0);
  assert.equal(matchText(pieces, "refused", false).length, 1);
});

test("an end at a piece boundary stays in its own piece", () => {
  const [m] = matchText([p("abc"), p("def")], "abc", false);
  assert.deepEqual(m?.end, [0, 3], "not [1, 0]");
});

test("spaces in the query match any run of spaces, tabs or no-break spaces", () => {
  assert.equal(matchText([p("a  \tb")], "a b", false).length, 1);
  assert.equal(matchText([p("a\u00a0b")], "a b", false).length, 1);
  assert.equal(matchText([p("ab")], "a b", false).length, 0);
});

test("regex characters are literal, and offsets are UTF-16 units", () => {
  assert.equal(matchText([p("a.b axb")], "a.b", false).length, 1);
  assert.equal(matchText([p("cost $5 (x)")], "$5 (x)", false).length, 1);
  const [m] = matchText([p("日本😀 ok")], "ok", false);
  assert.deepEqual(m?.start, [0, 5], "😀 is two units");
  // Unicode case folding.
  assert.equal(matchText([p("ÉTÉ")], "été", false).length, 1);
});

test("blank queries find nothing, and the cap holds", () => {
  assert.equal(matchText([p("x")], "", false).length, 0);
  assert.equal(matchText([p("x")], "   ", false).length, 0);
  assert.equal(matchText([p("x".repeat(50))], "x", false, 10).length, 10);
});
