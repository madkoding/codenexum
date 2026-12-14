import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import {
  initSchema,
  dbInsertChunks,
  dbDeleteFile,
  dbGetFileHash,
  dbSetFileHash,
  dbGetMeta,
  dbSetMeta,
  dbChunkCount,
  dbFileCount,
  dbSearch,
  dbClear,
  dbStatsByLang,
  buildFtsQuery,
  dbGetSchemaVersion,
  dbSetSchemaVersion,
  dbRawSearch,
  dbDeleteChunksForFile,
  dbRefreshFilesIndexed,
  dbDeleteFileHash,
  dbGetChunksForFile,
  dbFindFilesByPattern,
  dbTopFiles,
  SCHEMA_VERSION,
} from "../src/store";
import type { Chunk } from "../src/types";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  initSchema(db);
});

afterEach(() => {
  db.close();
});

const sampleChunks: Chunk[] = [
  {
    id: "f1:fn:handleAuth",
    file: "src/auth.ts",
    name: "handleAuth",
    type: "function",
    line: 42,
    lineEnd: 45,
    content: "function handleAuth(req, res, next)",
    body: "function handleAuth(req, res, next) {\n  return next();\n}",
    lang: "typescript",
  },
  {
    id: "f1:fn:validateToken",
    file: "src/auth.ts",
    name: "validateToken",
    type: "function",
    line: 50,
    lineEnd: 55,
    content: "function validateToken(token)",
    body: "function validateToken(token) {\n  return token === 'valid';\n}",
    lang: "typescript",
  },
  {
    id: "f2:class:UserService",
    file: "src/services/user.ts",
    name: "UserService",
    type: "class",
    line: 1,
    lineEnd: 20,
    content: "class UserService",
    body: "class UserService {\n  async getUsers() {}\n}",
    lang: "typescript",
  },
  {
    id: "f3:fn:parseConfig",
    file: "src/config.ts",
    name: "parseConfig",
    type: "function",
    line: 10,
    lineEnd: 15,
    content: "function parseConfig(raw)",
    body: "function parseConfig(raw) {\n  return JSON.parse(raw);\n}",
    lang: "typescript",
  },
];

test("initSchema creates tables", () => {
  const tables = db
    .query(
      "SELECT name FROM sqlite_master WHERE type='table' OR type='virtual' ORDER BY name",
    )
    .all() as { name: string }[];
  const names = tables.map((t) => t.name);
  expect(names).toContain("chunks_fts");
  expect(names).toContain("file_hashes");
  expect(names).toContain("meta");
  expect(names).toContain("edges");
});

test("dbInsertChunks inserts and dbChunkCount returns count", () => {
  dbInsertChunks(db, sampleChunks);
  expect(dbChunkCount(db)).toBe(4);
});

test("dbInsertChunks inserts duplicate chunks", () => {
  dbInsertChunks(db, [sampleChunks[0]]);
  dbInsertChunks(db, [sampleChunks[0]]);
  expect(dbChunkCount(db)).toBe(2);
});

test("dbDeleteFile removes chunks for a file", () => {
  dbInsertChunks(db, sampleChunks);
  dbDeleteFile(db, "src/auth.ts");
  expect(dbChunkCount(db)).toBe(2);
});

test("dbGetFileHash / dbSetFileHash round-trip", () => {
  dbSetFileHash(db, "src/auth.ts", "abc123");
  expect(dbGetFileHash(db, "src/auth.ts")).toBe("abc123");
  expect(dbGetFileHash(db, "nonexistent.ts")).toBeNull();
});

test("dbGetMeta / dbSetMeta round-trip", () => {
  dbSetMeta(db, "indexedAt", "2024-01-01");
  expect(dbGetMeta(db, "indexedAt")).toBe("2024-01-01");
  expect(dbGetMeta(db, "missing")).toBeNull();
});

test("dbFileCount returns unique file count", () => {
  dbInsertChunks(db, sampleChunks);
  expect(dbFileCount(db)).toBe(3);
});

test("dbSearch finds chunks by FTS", () => {
  dbInsertChunks(db, sampleChunks);
  const results = dbSearch(db, "handleAuth", 10);
  expect(results.length).toBeGreaterThanOrEqual(1);
  expect(results[0].name).toBe("handleAuth");
});

test("dbSearch returns empty for no match", () => {
  dbInsertChunks(db, sampleChunks);
  expect(dbSearch(db, "zzz_nonexistent", 10)).toEqual([]);
});

test("dbClear wipes all data", () => {
  dbInsertChunks(db, sampleChunks);
  dbClear(db);
  expect(dbChunkCount(db)).toBe(0);
  expect(dbFileCount(db)).toBe(0);
});

test("dbStatsByLang returns language breakdown", () => {
  dbInsertChunks(db, sampleChunks);
  const stats = dbStatsByLang(db);
  expect(stats.length).toBeGreaterThanOrEqual(1);
  const ts = stats.find((s) => s.ext === ".ts");
  expect(ts).toBeDefined();
  expect(ts!.n).toBe(4);
});

test("buildFtsQuery escapes special characters", () => {
  const q = buildFtsQuery("hello.world");
  expect(q).not.toContain(".");
});

test("buildFtsQuery handles multi-word queries", () => {
  const q = buildFtsQuery("auth function");
  expect(q).toContain("auth");
  expect(q).toContain("function");
});

test("initSchema is idempotent and keeps data on an up-to-date schema", () => {
  dbInsertChunks(db, sampleChunks);
  initSchema(db);
  expect(dbChunkCount(db)).toBe(4);
});

test("initSchema rebuilds an outdated chunks_fts table missing columns", () => {
  const old = new Database(":memory:");
  try {
    old.exec("CREATE VIRTUAL TABLE chunks_fts USING fts5(name, content)");
    old.exec("INSERT INTO chunks_fts (name, content) VALUES ('legacy', 'x')");
    initSchema(old);
    const cols = (
      old.query("PRAGMA table_info(chunks_fts)").all() as { name: string }[]
    ).map((c) => c.name);
    expect(cols).toContain("lang");
    expect(cols).toContain("body");
    expect(dbChunkCount(old)).toBe(0);
    dbInsertChunks(old, [sampleChunks[0]]);
    expect(dbSearch(old, "handleAuth", 5)[0].file).toBe("src/auth.ts");
  } finally {
    old.close();
  }
});

test("dbInsertChunks skips duplicates within one batch", () => {
  dbInsertChunks(db, [sampleChunks[0], sampleChunks[0], sampleChunks[1]]);
  expect(dbChunkCount(db)).toBe(2);
});

test("dbInsertChunks truncates long content to 200 characters plus an ellipsis", () => {
  const long = { ...sampleChunks[0], content: "x".repeat(500) };
  dbInsertChunks(db, [long]);
  const [row] = dbGetChunksForFile(db, "src/auth.ts");
  expect(row.content).toBe("x".repeat(200) + "…");
  expect(row.body).toBe(long.body);
});

test("dbInsertChunks rolls back the whole batch when one insert fails", () => {
  const bad = { ...sampleChunks[1], line: Symbol("bad") } as unknown as Chunk;
  expect(() => dbInsertChunks(db, [sampleChunks[0], bad])).toThrow();
  expect(dbChunkCount(db)).toBe(0);
  expect(dbFileCount(db)).toBe(0);
});

test("dbGetSchemaVersion defaults to 0 and round-trips dbSetSchemaVersion", () => {
  expect(dbGetSchemaVersion(db)).toBe(0);
  dbSetSchemaVersion(db, SCHEMA_VERSION);
  expect(dbGetSchemaVersion(db)).toBe(SCHEMA_VERSION);
  expect(dbGetMeta(db, "schema_version")).toBe(String(SCHEMA_VERSION));
});

test("dbGetSchemaVersion treats invalid or negative stored values as 0", () => {
  dbSetMeta(db, "schema_version", "not-a-number");
  expect(dbGetSchemaVersion(db)).toBe(0);
  dbSetMeta(db, "schema_version", "-4");
  expect(dbGetSchemaVersion(db)).toBe(0);
});

test("dbGetSchemaVersion returns 0 when the meta table is unavailable", () => {
  const bare = new Database(":memory:");
  try {
    expect(dbGetSchemaVersion(bare)).toBe(0);
  } finally {
    bare.close();
  }
});

test("buildFtsQuery ANDs prefix terms, de-duplicates, and ORs path-like queries", () => {
  expect(buildFtsQuery("auth auth token")).toBe('"auth"* AND "token"*');
  expect(buildFtsQuery("src/auth.ts")).toBe('"src"* OR "auth"* OR "ts"*');
  expect(buildFtsQuery("a ! ?")).toBe("");
});

test("buildFtsQuery caps the number of terms at 30", () => {
  const words = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
  expect(buildFtsQuery(words).split(" AND ")).toHaveLength(30);
});

test("dbSearch returns nothing for a query with no usable terms", () => {
  dbInsertChunks(db, sampleChunks);
  expect(dbSearch(db, "!", 10)).toEqual([]);
  expect(dbRawSearch(db, "?", 10)).toEqual([]);
});

test("dbSearch falls back to substring matching when FTS finds nothing", () => {
  dbInsertChunks(db, sampleChunks);
  // "ok" is shorter than a trigram, so FTS5 cannot match it; the LIKE
  // fallback still finds "validateToken" through its name and body.
  const results = dbSearch(db, "ok", 10);
  expect(results.map((r) => r.name)).toEqual(["validateToken"]);
  expect(results[0].score).toBe(0);
});

test("dbRawSearch finds chunks by FTS and honours the limit", () => {
  dbInsertChunks(db, sampleChunks);
  const results = dbRawSearch(db, "function", 2);
  expect(results).toHaveLength(2);
  for (const r of results) expect(r.type).toBe("function");
  expect(dbRawSearch(db, "parseConfig", 10).map((r) => r.name)).toEqual([
    "parseConfig",
  ]);
});

test("dbRawSearch falls back to substring matching when FTS finds nothing", () => {
  dbInsertChunks(db, sampleChunks);
  expect(dbRawSearch(db, "ok", 10).map((r) => r.name)).toEqual([
    "validateToken",
  ]);
});

test("dbDeleteChunksForFile + dbRefreshFilesIndexed keep the file list in sync", () => {
  dbInsertChunks(db, sampleChunks);
  dbDeleteChunksForFile(db, "src/config.ts");
  expect(dbChunkCount(db)).toBe(3);
  // files_indexed is only pruned on refresh.
  expect(dbFileCount(db)).toBe(3);
  dbRefreshFilesIndexed(db);
  expect(dbFileCount(db)).toBe(2);
});

test("dbDeleteFileHash removes only that file's hash", () => {
  dbSetFileHash(db, "a.ts", "h1");
  dbSetFileHash(db, "b.ts", "h2");
  dbDeleteFileHash(db, "a.ts");
  expect(dbGetFileHash(db, "a.ts")).toBeNull();
  expect(dbGetFileHash(db, "b.ts")).toBe("h2");
});

test("dbDeleteFile also clears the file hash and indexed-file entry", () => {
  dbInsertChunks(db, sampleChunks);
  dbSetFileHash(db, "src/auth.ts", "abc");
  dbDeleteFile(db, "src/auth.ts");
  expect(dbGetFileHash(db, "src/auth.ts")).toBeNull();
  expect(dbFileCount(db)).toBe(2);
  expect(dbGetChunksForFile(db, "src/auth.ts")).toEqual([]);
});

test("dbGetChunksForFile returns a file's chunks ordered by line", () => {
  dbInsertChunks(db, [sampleChunks[1], sampleChunks[0], sampleChunks[2]]);
  const rows = dbGetChunksForFile(db, "src/auth.ts");
  expect(rows.map((r) => [r.name, r.line])).toEqual([
    ["handleAuth", 42],
    ["validateToken", 50],
  ]);
});

test("dbFindFilesByPattern supports * and ? globs case-insensitively", () => {
  dbInsertChunks(db, sampleChunks);
  expect(dbFindFilesByPattern(db, "src/*.ts").sort()).toEqual([
    "src/auth.ts",
    "src/config.ts",
    "src/services/user.ts",
  ]);
  expect(dbFindFilesByPattern(db, "**/user.ts")).toEqual([
    "src/services/user.ts",
  ]);
  expect(dbFindFilesByPattern(db, "SRC/AUT?.TS")).toEqual(["src/auth.ts"]);
});

test("dbFindFilesByPattern treats % and _ literally", () => {
  dbInsertChunks(db, [
    { ...sampleChunks[0], file: "src/a_b.ts" },
    { ...sampleChunks[1], file: "src/axb.ts" },
  ]);
  expect(dbFindFilesByPattern(db, "src/a_b.ts")).toEqual(["src/a_b.ts"]);
  expect(dbFindFilesByPattern(db, "%")).toEqual([]);
});

test("dbStatsByLang sorts extensions by chunk count, descending", () => {
  dbInsertChunks(db, [
    ...sampleChunks,
    { ...sampleChunks[0], id: "py1", file: "tool.py", lang: "python" },
  ]);
  expect(dbStatsByLang(db)).toEqual([
    { ext: ".ts", n: 4 },
    { ext: ".py", n: 1 },
  ]);
});

test("dbTopFiles lists files with the most chunks first, up to the limit", () => {
  dbInsertChunks(db, sampleChunks);
  const top = dbTopFiles(db);
  expect(top[0]).toEqual({ file: "src/auth.ts", n: 2 });
  expect(top).toHaveLength(3);
  expect(dbTopFiles(db, 1)).toEqual([{ file: "src/auth.ts", n: 2 }]);
});
