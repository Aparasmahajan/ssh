/**
 * SQL autocomplete tests. `npm run test:sql`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { complete, inLiteral, quoteIdent, tableRefs, type DbSchema } from "../src/lib/sqlComplete.ts";

const schema: DbSchema = {
  default_schema: "public",
  truncated: false,
  tables: [
    { schema: "public", name: "users", view: false, columns: [{ name: "id", ty: "integer" }, { name: "email", ty: "text" }, { name: "created_at", ty: "timestamp" }] },
    { schema: "public", name: "orders", view: false, columns: [{ name: "id", ty: "integer" }, { name: "user_id", ty: "integer" }, { name: "total", ty: "numeric" }] },
    { schema: "public", name: "active_users", view: true, columns: [{ name: "id", ty: "integer" }] },
    { schema: "audit", name: "events", view: false, columns: [{ name: "at", ty: "timestamptz" }, { name: "what", ty: "text" }] },
    { schema: "public", name: "Mixed", view: false, columns: [{ name: "Value", ty: "int" }] },
  ],
};

/** Complete at the `|` in `s`. */
function at(s: string, force = false, engine: "postgres" | "mysql" | "sqlite" = "postgres") {
  const caret = s.indexOf("|");
  return complete(s.replace("|", ""), caret, schema, engine, force);
}
const labels = (s: string, force = false) => at(s, force)?.items.map((i) => i.label) ?? [];

test("after FROM, tables come first and other schemas are qualified", () => {
  const l = labels("select * from us|");
  assert.equal(l[0], "users");
  assert.ok(l.includes("active_users"));
  const ev = at("select * from eve|")!.items[0]!;
  assert.equal(ev.label, "audit.events");
  assert.equal(ev.insert, "audit.events");
});

test("after alias dot, that table's columns in order", () => {
  assert.deepEqual(labels("select o.| from orders o", true), ["id", "user_id", "total"]);
  assert.deepEqual(labels("select u.em| from users as u"), ["email"]);
  // A table name works as its own qualifier.
  assert.deepEqual(labels("select orders.tot| from orders"), ["total"]);
});

test("after schema dot, that schema's tables, inserted unqualified", () => {
  const c = at("select * from audit.ev|")!;
  assert.deepEqual(c.items.map((i) => i.label), ["events"]);
  assert.equal(c.items[0]!.insert, "events");
});

test("in a select list, the named tables' columns rank first", () => {
  const l = labels("select tot| from orders");
  assert.equal(l[0], "total");
  const u = labels("select cre| from users");
  assert.equal(u[0], "created_at");
});

test("keywords follow the case the user types", () => {
  const c = at("SEL|")!;
  assert.equal(c.items.find((i) => i.kind === "keyword")!.insert, "SELECT");
  assert.equal(at("sel|")!.items.find((i) => i.kind === "keyword")!.insert, "select");
});

test("the replaced range is the whole word around the caret", () => {
  const c = at("select * from us|ers_old")!;
  assert.equal(c.from, 14);
  assert.equal(c.to, 23);
});

test("nothing inside strings or comments, or for numbers", () => {
  assert.equal(at("select 'us|"), null);
  assert.equal(at("select * -- us|"), null);
  assert.equal(at("select /* us| */"), null);
  assert.equal(at("select 12|"), null);
  assert.ok(at("select 'x' from us|"), "a closed string ends before the caret");
  assert.equal(inLiteral("it's", 4), true);
});

test("no popup for nothing typed unless forced, or for a finished word", () => {
  assert.equal(at("select |"), null);
  assert.ok(at("select |", true));
  assert.equal(at("select * from orders|"), null);
});

test("identifiers are quoted only where the engine needs it", () => {
  assert.equal(quoteIdent("users", "postgres"), "users");
  assert.equal(quoteIdent("Mixed", "postgres"), '"Mixed"');
  assert.equal(quoteIdent("Mixed", "mysql"), "Mixed");
  assert.equal(quoteIdent("order", "mysql"), "`order`");
  assert.equal(quoteIdent("my table", "sqlite"), '"my table"');
  assert.equal(quoteIdent('a"b', "postgres"), '"a""b"');
});

test("FROM items do not read the next keyword as an alias", () => {
  const r = tableRefs("select * from users where id = 1", schema);
  assert.ok(r.has("users"));
  assert.ok(!r.has("where"));
  const j = tableRefs("select * from users u join orders o on o.user_id = u.id", schema);
  assert.equal(j.get("u")?.name, "users");
  assert.equal(j.get("o")?.name, "orders");
});
