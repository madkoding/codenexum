import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, unlinkSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import {
  walk,
  parseFile,
  indexProject,
  updateFile,
  getMaxFiles,
  getMaxFileBytes,
  isOversized,
  recordIndexEvent,
  getRecentIndexEvents,
  debouncedUpdateFile,
  startWatching,
  stopWatching,
  stopAllWatchers,
  type LogFn,
} from "../src/mcp/indexer";
import {
  initSchema,
  dbInsertChunks,
  dbGetFileHash,
  dbChunkCount,
} from "../../../packages/sql/src/store";

let tmpDir: string;
let db: Database;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "ctx-test-"));
  db = new Database(":memory:");
  initSchema(db);
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true });
});

test("hash returns consistent sha256", () => {
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const h1 = hash("hello");
  const h2 = hash("hello");
  const h3 = hash("world");
  expect(h1).toBe(h2);
  expect(h1).not.toBe(h3);
  expect(h1.length).toBe(64);
});

test("walk finds files recursively", () => {
  mkdirSync(join(tmpDir, "sub"), { recursive: true });
  writeFileSync(join(tmpDir, "a.ts"), "function a() {}");
  writeFileSync(join(tmpDir, "sub", "b.ts"), "function b() {}");
  const files = walk(tmpDir, new Set());
  expect(files).toContain(join(tmpDir, "a.ts"));
  expect(files).toContain(join(tmpDir, "sub", "b.ts"));
});

test("walk ignores node_modules", () => {
  mkdirSync(join(tmpDir, "node_modules"), { recursive: true });
  writeFileSync(join(tmpDir, "node_modules", "lib.ts"), "function lib() {}");
  writeFileSync(join(tmpDir, "a.ts"), "function a() {}");
  const files = walk(tmpDir, new Set());
  expect(files).not.toContain(join(tmpDir, "node_modules", "lib.ts"));
  expect(files).toContain(join(tmpDir, "a.ts"));
});

test("parseFile returns chunks for a valid file", () => {
  writeFileSync(join(tmpDir, "test.ts"), "function hello() {\n  return 1\n}\n");
  const chunks = parseFile(join(tmpDir, "test.ts"));
  expect(chunks.length).toBeGreaterThanOrEqual(1);
  expect(chunks[0].name).toBe("hello");
});

test("parseFile returns empty for unsupported extension", () => {
  writeFileSync(join(tmpDir, "test.xyz"), "some content");
  const chunks = parseFile(join(tmpDir, "test.xyz"));
  expect(chunks).toEqual([]);
});

test("indexProject indexes files", () => {
  writeFileSync(join(tmpDir, "a.ts"), "function foo() {}\nfunction bar() {}");
  writeFileSync(join(tmpDir, "b.ts"), "function baz() {}");
  const result = indexProject(tmpDir);
  expect(result.chunks.length).toBe(3);
});

test("indexProject stores file hashes", () => {
  writeFileSync(join(tmpDir, "a.ts"), "function foo() {}");
  const result = indexProject(tmpDir);
  expect(Object.keys(result.fileHashes).length).toBeGreaterThanOrEqual(1);
});

test("updateFile updates a single file", () => {
  writeFileSync(join(tmpDir, "a.ts"), "function foo() {}");
  const result = indexProject(tmpDir);
  for (const c of result.chunks) dbInsertChunks(db, [c]);
  writeFileSync(join(tmpDir, "a.ts"), "function foo() {}\nfunction bar() {}");
  updateFile(db, join(tmpDir, "a.ts"));
  expect(dbChunkCount(db)).toBe(2);
});

// --- additional coverage ---

function withEnv(key: string, value: string, fn: () => void): void {
  const prev = process.env[key];
  process.env[key] = value;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

function collectLog(): { log: LogFn; entries: [string, string, any][] } {
  const entries: [string, string, any][] = [];
  return { log: (lvl, msg, extra) => entries.push([lvl, msg, extra]), entries };
}

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await Bun.sleep(25);
  }
}

test("getMaxFiles / getMaxFileBytes read valid env overrides", () => {
  withEnv("CODENEXUM_MAX_FILES", "42", () => expect(getMaxFiles()).toBe(42));
  withEnv("CODENEXUM_MAX_FILES", "-3", () => expect(getMaxFiles()).toBe(10000));
  withEnv("CODENEXUM_MAX_FILE_BYTES", "2048", () =>
    expect(getMaxFileBytes()).toBe(2048),
  );
  withEnv("CODENEXUM_MAX_FILE_BYTES", "abc", () =>
    expect(getMaxFileBytes()).toBe(1024 * 1024),
  );
});

test("isOversized treats missing files as oversized", () => {
  expect(isOversized(join(tmpDir, "missing.ts"))).toBe(true);
  writeFileSync(join(tmpDir, "small.ts"), "x");
  expect(isOversized(join(tmpDir, "small.ts"))).toBe(false);
  expect(isOversized(join(tmpDir, "small.ts"), 0)).toBe(true);
});

test("walk returns empty for unreadable directories and skips seen dirs", () => {
  expect(walk(join(tmpDir, "does-not-exist"), new Set())).toEqual([]);
  writeFileSync(join(tmpDir, "a.ts"), "function a() {}");
  const seen = new Set<string>();
  expect(walk(tmpDir, seen).length).toBe(1);
  expect(walk(tmpDir, seen)).toEqual([]);
});

test("indexProject caps file count and reports progress", () => {
  for (let i = 0; i < 3; i++)
    writeFileSync(join(tmpDir, `f${i}.ts`), `function f${i}() {}`);
  const capped = indexProject(tmpDir, 2);
  expect(capped.capped).toBe(true);
  expect(capped.files).toBe(2);

  const calls: [number, number, string][] = [];
  const full = indexProject(tmpDir, 100, (cur, total, file) => {
    calls.push([cur, total, file]);
  });
  expect(full.capped).toBe(false);
  expect(full.files).toBe(3);
  expect(calls.length).toBe(1);
  expect(calls[0][0]).toBe(3);
  expect(calls[0][1]).toBe(3);

  // a throwing progress callback must not abort indexing
  const safe = indexProject(tmpDir, 100, () => {
    throw new Error("boom");
  });
  expect(safe.chunks.length).toBe(3);
});

test("recordIndexEvent keeps the 20 most recent events, newest first", () => {
  for (let i = 0; i < 25; i++)
    recordIndexEvent({ file: `/x/${i}.ts`, ts: i, action: "add" });
  const events = getRecentIndexEvents();
  expect(events.length).toBe(20);
  expect(events[0].file).toBe("/x/24.ts");
  expect(events[19].file).toBe("/x/5.ts");
  // returned array is a copy
  events.length = 0;
  expect(getRecentIndexEvents().length).toBe(20);
});

test("updateFile rejects non-code and generated paths", () => {
  writeFileSync(join(tmpDir, "notes.txt"), "hi");
  expect(updateFile(db, join(tmpDir, "notes.txt"))).toBe(false);
  writeFileSync(join(tmpDir, "app.min.ts"), "function m() {}");
  expect(updateFile(db, join(tmpDir, "app.min.ts"))).toBe(false);
  expect(dbChunkCount(db)).toBe(0);
});

test("updateFile logs and skips oversized files", () => {
  const fp = join(tmpDir, "big.ts");
  writeFileSync(fp, "function big() {}\n".repeat(10));
  const { log, entries } = collectLog();
  withEnv("CODENEXUM_MAX_FILE_BYTES", "10", () => {
    expect(updateFile(db, fp, log)).toBe(false);
  });
  expect(entries).toEqual([["warn", "skipping oversized file", { file: fp }]]);
});

test("updateFile logs unreadable files", () => {
  const fp = join(tmpDir, "dir.ts");
  mkdirSync(fp);
  const { log, entries } = collectLog();
  expect(updateFile(db, fp, log)).toBe(false);
  expect(entries).toEqual([["warn", "failed to read file", { file: fp }]]);
});

test("updateFile indexes, records event, and skips unchanged content", () => {
  const fp = join(tmpDir, "u.ts");
  writeFileSync(fp, "function one() {}\nfunction two() {}");
  const { log, entries } = collectLog();
  expect(updateFile(db, fp, log)).toBe(true);
  expect(dbChunkCount(db)).toBe(2);
  expect(dbGetFileHash(db, fp)).toBe(
    createHash("sha256").update(fs.readFileSync(fp, "utf-8")).digest("hex"),
  );
  expect(entries.length).toBe(1);
  expect(entries[0][0]).toBe("debug");
  expect(entries[0][1]).toBe("reindexed file");
  expect(entries[0][2]).toMatchObject({ file: fp, chunks: 2 });
  expect(getRecentIndexEvents()[0]).toMatchObject({ file: fp, action: "change" });
  // same content: no-op
  expect(updateFile(db, fp, log)).toBe(false);
  expect(entries.length).toBe(1);
});

test("debouncedUpdateFile coalesces rapid calls into one update", async () => {
  const fp = join(tmpDir, "d.ts");
  writeFileSync(fp, "function d() {}");
  const { log, entries } = collectLog();
  debouncedUpdateFile(db, fp, 20, log);
  debouncedUpdateFile(db, fp, 20, log);
  expect(dbGetFileHash(db, fp)).toBeNull();
  await waitFor(() => dbGetFileHash(db, fp) !== null);
  await Bun.sleep(40);
  expect(entries.filter(([, m]) => m === "reindexed file").length).toBe(1);
  expect(dbChunkCount(db)).toBe(1);
});

test("debouncedUpdateFile swallows errors from updateFile", async () => {
  const fp = join(tmpDir, "e.ts");
  writeFileSync(fp, "function e() {}");
  const closed = new Database(":memory:");
  closed.close();
  debouncedUpdateFile(closed, fp, 5);
  await Bun.sleep(40);
  // nothing thrown; the real db is untouched
  expect(dbChunkCount(db)).toBe(0);
});

test("startWatching reindexes changed files and handles deletes", async () => {
  const { log, entries } = collectLog();
  try {
    startWatching(tmpDir, db, log);
    startWatching(tmpDir, db, log); // second call is a no-op
    expect(entries.filter(([, m]) => m === "started watching")).toEqual([
      ["info", "started watching", { root: tmpDir }],
    ]);

    const fp = join(tmpDir, "w.ts");
    writeFileSync(fp, "function watched() {}");
    // ignored / generated paths are filtered out by the watcher callback
    mkdirSync(join(tmpDir, "dist"));
    writeFileSync(join(tmpDir, "dist", "out.ts"), "function gen() {}");
    writeFileSync(join(tmpDir, "vendor"), "x");

    await waitFor(() => dbGetFileHash(db, fp) !== null);
    expect(dbChunkCount(db)).toBe(1);
    expect(dbGetFileHash(db, join(tmpDir, "dist", "out.ts"))).toBeNull();

    unlinkSync(fp);
    await waitFor(() => dbGetFileHash(db, fp) === null);
    expect(dbChunkCount(db)).toBe(0);
    await waitFor(() =>
      getRecentIndexEvents().some((e) => e.file === fp && e.action === "delete"),
    );
  } finally {
    stopWatching(tmpDir);
  }
  stopWatching(tmpDir); // unknown root is a no-op
});

test("startWatching swallows db errors on delete events", async () => {
  const closed = new Database(":memory:");
  closed.close();
  const fp = join(tmpDir, "gone.ts");
  writeFileSync(fp, "function gone() {}");
  try {
    startWatching(tmpDir, closed);
    await Bun.sleep(50);
    unlinkSync(fp);
    await waitFor(() =>
      getRecentIndexEvents().some((e) => e.file === fp && e.action === "delete"),
    );
  } finally {
    stopAllWatchers();
  }
});

test("startWatching logs watcher errors and stopAllWatchers closes all", () => {
  const second = mkdtempSync(join(tmpdir(), "ctx-test-"));
  const spy = spyOn(fs, "watch");
  const { log, entries } = collectLog();
  try {
    startWatching(tmpDir, db, log);
    startWatching(second, db);
    expect(spy).toHaveBeenCalledTimes(2);
    const watcher = spy.mock.results[0].value as fs.FSWatcher;
    watcher.emit("error", new Error("disk gone"));
    expect(entries).toContainEqual([
      "warn",
      "watcher error",
      { error: "disk gone", root: tmpDir },
    ]);
    // second watcher had no logger; emitting must not throw
    (spy.mock.results[1].value as fs.FSWatcher).emit("error", new Error("x"));

    const closeSpies = spy.mock.results.map((r) =>
      spyOn(r.value as fs.FSWatcher, "close"),
    );
    stopAllWatchers();
    for (const c of closeSpies) expect(c).toHaveBeenCalledTimes(1);
    // after stopping, the same root can be watched again
    startWatching(tmpDir, db);
    expect(spy).toHaveBeenCalledTimes(3);
  } finally {
    stopAllWatchers();
    spy.mockRestore();
    rmSync(second, { recursive: true, force: true });
  }
});

test("stopWatching ignores errors thrown by watcher.close", () => {
  const spy = spyOn(fs, "watch");
  try {
    startWatching(tmpDir, db);
    const watcher = spy.mock.results[0].value as fs.FSWatcher;
    const realClose = watcher.close.bind(watcher);
    const closeSpy = spyOn(watcher, "close").mockImplementation(() => {
      realClose();
      throw new Error("close failed");
    });
    expect(() => stopWatching(tmpDir)).not.toThrow();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  } finally {
    stopAllWatchers();
    spy.mockRestore();
  }
});

test("watcher ignores events with no filename (root removed)", async () => {
  const root = mkdtempSync(join(tmpdir(), "ctx-test-"));
  try {
    startWatching(root, db);
    rmSync(root, { recursive: true, force: true });
    await Bun.sleep(100);
    expect(dbChunkCount(db)).toBe(0);
  } finally {
    stopWatching(root);
    rmSync(root, { recursive: true, force: true });
  }
});
