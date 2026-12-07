/**
 * SFTP pane helper tests. `npm run test:fs`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  badName,
  crumbs,
  formatOctal,
  freshName,
  joinPath,
  kindLabel,
  modeString,
  parentPath,
  parseOctal,
  sortEntries,
  visibleEntries,
  type PaneEntry,
} from "../src/lib/fsPane.ts";

const e = (name: string, kind: PaneEntry["kind"] = "file", size = 0, modified: number | null = null): PaneEntry => ({
  name,
  kind,
  size,
  modified,
  permissions: "rw-r--r--",
  octal: "0644",
});

test("paths join and climb in their own style", () => {
  assert.equal(joinPath("remote", "/home/u/", "a"), "/home/u/a");
  assert.equal(joinPath("remote", "/", "etc"), "/etc");
  assert.equal(joinPath("local", "C:\\Users", "me"), "C:\\Users\\me");
  assert.equal(joinPath("local", "C:\\", "Users"), "C:\\Users");
  assert.equal(parentPath("remote", "/home/u"), "/home");
  assert.equal(parentPath("remote", "/home"), "/");
  assert.equal(parentPath("remote", "/"), null);
  assert.equal(parentPath("local", "C:\\Users\\me"), "C:\\Users");
  assert.equal(parentPath("local", "C:\\Users"), "C:\\");
  assert.equal(parentPath("local", "C:\\"), null);
});

test("breadcrumbs carry the path each segment opens", () => {
  assert.deepEqual(crumbs("remote", "/var/log"), [
    { label: "/", path: "/" },
    { label: "var", path: "/var" },
    { label: "log", path: "/var/log" },
  ]);
  assert.deepEqual(crumbs("remote", "/"), [{ label: "/", path: "/" }]);
  assert.deepEqual(crumbs("local", "C:\\Users\\me"), [
    { label: "C:", path: "C:\\" },
    { label: "Users", path: "C:\\Users" },
    { label: "me", path: "C:\\Users\\me" },
  ]);
});

test("folders come first under every sort, names compare naturally", () => {
  const list = [e("b10.txt", "file", 5, 3), e("zdir", "dir"), e("b2.txt", "file", 50, 1), e("Adir", "dir"), e("a.log", "file", 9, 2)];
  assert.deepEqual(sortEntries(list, { key: "name", asc: true }).map((x) => x.name), ["Adir", "zdir", "a.log", "b2.txt", "b10.txt"]);
  assert.deepEqual(sortEntries(list, { key: "name", asc: false }).map((x) => x.name), ["zdir", "Adir", "b10.txt", "b2.txt", "a.log"]);
  assert.deepEqual(sortEntries(list, { key: "size", asc: false }).map((x) => x.name), ["Adir", "zdir", "b2.txt", "a.log", "b10.txt"]);
  assert.deepEqual(sortEntries(list, { key: "modified", asc: true }).map((x) => x.name), ["Adir", "zdir", "b2.txt", "a.log", "b10.txt"]);
  assert.deepEqual(sortEntries(list, { key: "kind", asc: true }).map((x) => x.name), ["Adir", "zdir", "a.log", "b2.txt", "b10.txt"]);
});

test("kind is the extension, folder or link", () => {
  assert.equal(kindLabel(e("x.TAR")), "tar");
  assert.equal(kindLabel(e(".bashrc")), "file");
  assert.equal(kindLabel(e("Makefile")), "file");
  assert.equal(kindLabel(e("d", "dir")), "folder");
  assert.equal(kindLabel(e("l", "symlink")), "link");
});

test("hidden files and the filter", () => {
  const list = [e(".env"), e("Readme.md"), e("src", "dir")];
  assert.deepEqual(visibleEntries(list, "", false).map((x) => x.name), ["Readme.md", "src"]);
  assert.deepEqual(visibleEntries(list, "", true).length, 3);
  assert.deepEqual(visibleEntries(list, "READ", true).map((x) => x.name), ["Readme.md"]);
});

test("names and modes", () => {
  assert.equal(badName("ok.txt", "remote"), null);
  assert.ok(badName("a/b", "remote"));
  assert.equal(badName("a\\b", "remote"), null, "a backslash is a legal POSIX name");
  assert.ok(badName("a\\b", "local"));
  assert.ok(badName("..", "remote"));
  assert.ok(badName("  ", "remote"));
  assert.equal(parseOctal("755"), 0o755);
  assert.equal(parseOctal("0644"), 0o644);
  assert.equal(parseOctal("0888"), null);
  assert.equal(parseOctal("12345"), null);
  assert.equal(formatOctal(0o755), "0755");
  assert.equal(modeString(0o754), "rwxr-xr--");
  assert.equal(freshName("New folder", new Set(["New folder", "New folder 2"])), "New folder 3");
});
