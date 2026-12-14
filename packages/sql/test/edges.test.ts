import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import {
  initSchema,
  dbInsertChunks,
  dbInsertEdges,
  dbFindRelated,
  dbFindImpacted,
  dbEdgeCount,
  dbDeleteEdgesForFile,
  dbFindLoadedFiles,
} from "../src/store";
import { extractEdges, resolveRelativePath } from "../src/edges";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Chunk } from "../src/types";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  initSchema(db);
});

afterEach(() => {
  db.close();
});

test("extractEdges: function calls another function", () => {
  const chunks: Chunk[] = [
    {
      id: "a:fn:foo",
      file: "a.ts",
      name: "foo",
      type: "function",
      line: 1,
      lineEnd: 3,
      content: "function foo()",
      body: "function foo() { bar() }",
      lang: "ts",
    },
    {
      id: "b:fn:bar",
      file: "b.ts",
      name: "bar",
      type: "function",
      line: 1,
      lineEnd: 3,
      content: "function bar()",
      body: "function bar() { return 1 }",
      lang: "ts",
    },
  ];
  const edges = extractEdges(chunks);
  expect(edges.length).toBeGreaterThanOrEqual(1);
  const fooToBar = edges.find(
    (e) => e.sourceSymbol === "foo" && e.targetSymbol === "bar",
  );
  expect(fooToBar).toBeDefined();
});

test("dbInsertEdges and dbEdgeCount", () => {
  dbInsertEdges(db, [
    {
      sourceFile: "a.ts",
      sourceSymbol: "foo",
      targetFile: "b.ts",
      targetSymbol: "bar",
      kind: "call",
    },
    {
      sourceFile: "b.ts",
      sourceSymbol: "Derived",
      targetFile: "a.ts",
      targetSymbol: "Base",
      kind: "extend",
    },
  ]);
  expect(dbEdgeCount(db)).toBe(2);
});

test("dbFindRelated returns related chunks", () => {
  dbInsertChunks(db, [
    {
      id: "a:fn:foo",
      file: "a.ts",
      name: "foo",
      type: "function",
      line: 1,
      lineEnd: 3,
      content: "function foo()",
      body: "function foo() { bar() }",
      lang: "ts",
    },
    {
      id: "b:fn:bar",
      file: "b.ts",
      name: "bar",
      type: "function",
      line: 1,
      lineEnd: 3,
      content: "function bar()",
      body: "function bar() { return 1 }",
      lang: "ts",
    },
  ]);
  dbInsertEdges(db, [
    {
      sourceFile: "a.ts",
      sourceSymbol: "foo",
      targetFile: "b.ts",
      targetSymbol: "bar",
      kind: "call",
    },
  ]);
  const related = dbFindRelated(db, "a.ts", "foo");
  expect(related.length).toBeGreaterThanOrEqual(1);
  expect(related[0].symbol).toBe("bar");
});

test("dbFindImpacted returns impacted chunks", () => {
  dbInsertChunks(db, [
    {
      id: "a:fn:foo",
      file: "a.ts",
      name: "foo",
      type: "function",
      line: 1,
      lineEnd: 3,
      content: "function foo()",
      body: "function foo() { bar() }",
      lang: "ts",
    },
    {
      id: "b:fn:bar",
      file: "b.ts",
      name: "bar",
      type: "function",
      line: 1,
      lineEnd: 3,
      content: "function bar()",
      body: "function bar() { return 1 }",
      lang: "ts",
    },
  ]);
  dbInsertEdges(db, [
    {
      sourceFile: "a.ts",
      sourceSymbol: "foo",
      targetFile: "b.ts",
      targetSymbol: "bar",
      kind: "call",
    },
  ]);
  const impacted = dbFindImpacted(db, ["b.ts"]);
  expect(impacted.length).toBeGreaterThanOrEqual(1);
  expect(impacted[0].dependent).toBe("a.ts");
});

function chunk(
  file: string,
  name: string,
  type: Chunk["type"],
  body: string,
): Chunk {
  return {
    id: `${file}:${type}:${name}`,
    file,
    name,
    type,
    line: 1,
    lineEnd: 1,
    content: body,
    body,
    lang: "ts",
  };
}

test("resolveRelativePath ignores non-relative (package) imports", () => {
  expect(resolveRelativePath("/proj/src/a.ts", "react")).toBeNull();
  expect(resolveRelativePath("/proj/src/a.ts", "@scope/pkg")).toBeNull();
});

test("resolveRelativePath keeps an explicit extension and normalizes the path", () => {
  expect(resolveRelativePath("/proj/src/a.ts", "../lib/b.js")).toBe(
    "/proj/lib/b.js",
  );
});

test("resolveRelativePath finds an existing file or directory index on disk", () => {
  const root = mkdtempSync(join(tmpdir(), "codenexum-edges-"));
  try {
    mkdirSync(join(root, "src", "widgets"), { recursive: true });
    writeFileSync(join(root, "src", "button.tsx"), "");
    writeFileSync(join(root, "src", "widgets", "index.js"), "");
    const from = join(root, "src", "app.ts");
    expect(resolveRelativePath(from, "./button")).toBe(
      join(root, "src", "button.tsx"),
    );
    expect(resolveRelativePath(from, "./widgets")).toBe(
      join(root, "src", "widgets", "index.js"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveRelativePath defaults to .ts when nothing matches on disk", () => {
  expect(
    resolveRelativePath("/nonexistent-codenexum/src/a.ts", "./missing"),
  ).toBe("/nonexistent-codenexum/src/missing.ts");
});

test("extractEdges never links calls from import chunks or across the same file", () => {
  const edges = extractEdges([
    chunk("a.ts", "imports", "import", 'import { helper } from "./b"; helper()'),
    chunk("a.ts", "local", "function", "function local() { sibling() }"),
    chunk("a.ts", "sibling", "function", "function sibling() {}"),
    chunk("b.ts", "helper", "function", "function helper() {}"),
  ]);
  expect(edges.filter((e) => e.kind === "call")).toEqual([]);
});

test("extractEdges skips language keywords that look like calls", () => {
  const edges = extractEdges([
    chunk("a.ts", "run", "function", "function run() { if (x) { return (y) } }"),
    chunk("b.ts", "if", "function", "function if() {}"),
    chunk("b.ts", "return", "function", "function return() {}"),
  ]);
  expect(edges).toEqual([]);
});

test("extractEdges links a class to an interface it implements in another file", () => {
  const edges = extractEdges([
    chunk(
      "models.ts",
      "models",
      "class",
      "class Cat implements Pet {}\nclass Dog implements Pet, Serializable {}",
    ),
    chunk("contracts.ts", "Serializable", "interface", "interface Serializable {}"),
  ]);
  expect(edges).toContainEqual({
    sourceFile: "models.ts",
    sourceSymbol: "models",
    targetFile: "contracts.ts",
    targetSymbol: "Serializable",
    kind: "implement",
  });
});

test("dbDeleteEdgesForFile removes only edges whose source is that file", () => {
  dbInsertEdges(db, [
    { sourceFile: "a.ts", sourceSymbol: "foo", targetFile: "c.ts", targetSymbol: "baz", kind: "call" },
    { sourceFile: "b.ts", sourceSymbol: "bar", targetFile: "a.ts", targetSymbol: "foo", kind: "call" },
  ]);
  dbDeleteEdgesForFile(db, "a.ts");
  expect(dbEdgeCount(db)).toBe(1);
  expect(dbFindRelated(db, "a.ts", "foo")).toEqual([
    { kind: "call", file: "b.ts", symbol: "bar", direction: "in" },
  ]);
});

test("dbFindRelated reports both outgoing and incoming edges", () => {
  dbInsertEdges(db, [
    { sourceFile: "a.ts", sourceSymbol: "foo", targetFile: "b.ts", targetSymbol: "bar", kind: "call" },
    { sourceFile: "c.ts", sourceSymbol: "Sub", targetFile: "a.ts", targetSymbol: "foo", kind: "extend" },
  ]);
  expect(dbFindRelated(db, "a.ts", "foo")).toEqual([
    { kind: "call", file: "b.ts", symbol: "bar", direction: "out" },
    { kind: "extend", file: "c.ts", symbol: "Sub", direction: "in" },
  ]);
});

test("dbFindImpacted returns nothing for an empty file list", () => {
  dbInsertEdges(db, [
    { sourceFile: "a.ts", sourceSymbol: "foo", targetFile: "b.ts", targetSymbol: "bar", kind: "call" },
  ]);
  expect(dbFindImpacted(db, [])).toEqual([]);
});

test("dbFindLoadedFiles ranks targets by number of distinct dependents", () => {
  dbInsertEdges(db, [
    { sourceFile: "a.ts", sourceSymbol: "x", targetFile: "util.ts", targetSymbol: "u", kind: "call" },
    { sourceFile: "a.ts", sourceSymbol: "y", targetFile: "util.ts", targetSymbol: "v", kind: "call" },
    { sourceFile: "b.ts", sourceSymbol: "z", targetFile: "util.ts", targetSymbol: "u", kind: "call" },
    { sourceFile: "c.ts", sourceSymbol: "w", targetFile: "log.ts", targetSymbol: "log", kind: "call" },
  ]);
  expect(dbFindLoadedFiles(db)).toEqual([
    { file: "util.ts", n: 2 },
    { file: "log.ts", n: 1 },
  ]);
  expect(dbFindLoadedFiles(db, 1)).toEqual([{ file: "util.ts", n: 2 }]);
});

test("dbInsertEdges rolls back the whole batch when one insert fails", () => {
  const bad = { sourceFile: "b.ts", sourceSymbol: "bar", targetFile: "c.ts", targetSymbol: Symbol("x"), kind: "call" } as unknown as Parameters<typeof dbInsertEdges>[1][number];
  expect(() =>
    dbInsertEdges(db, [
      { sourceFile: "a.ts", sourceSymbol: "foo", targetFile: "b.ts", targetSymbol: "bar", kind: "call" },
      bad,
    ]),
  ).toThrow();
  expect(dbEdgeCount(db)).toBe(0);
});
