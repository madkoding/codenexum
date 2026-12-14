import { test, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  utimesSync,
  existsSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type ToolCall = { tool: string; args: any };
type ToolHandler = (args: any) => any;

interface Stub {
  url: string;
  port: number;
  calls: ToolCall[];
  settingsRequests: number;
  handlers: Record<string, ToolHandler>;
  settings: () => Response;
  stop: () => void;
}

const servers: Stub[] = [];
const tempDirs: string[] = [];
let importSeq = 0;

const savedEnv = {
  HOME: process.env.HOME,
  CODENEXUM_MCP_URL: process.env.CODENEXUM_MCP_URL,
};
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

// The plugin debounces persistent-cache writes with a 5s setTimeout. Capture
// those callbacks so tests can flush them deterministically instead of
// sleeping; every other timer goes to the real implementation.
let saveCallbacks: Array<() => void> = [];
let clearedSaveTimers = 0;

beforeEach(() => {
  delete process.env.CODENEXUM_MCP_URL;
  saveCallbacks = [];
  clearedSaveTimers = 0;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: any[]) => {
    if (ms === 5000) {
      saveCallbacks.push(fn);
      return { fakeSaveTimer: saveCallbacks.length } as any;
    }
    return realSetTimeout(fn, ms, ...rest);
  }) as any;
  globalThis.clearTimeout = ((h: any) => {
    if (h && typeof h === "object" && "fakeSaveTimer" in h) {
      clearedSaveTimers++;
      return;
    }
    return realClearTimeout(h);
  }) as any;
});

afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (servers.length) servers.pop()!.stop();
  while (tempDirs.length)
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeHome(withConfigDir = true): string {
  const home = mkdtempSync(join(tmpdir(), "cnx-plugin-test-"));
  tempDirs.push(home);
  if (withConfigDir) mkdirSync(join(home, ".config", "codenexum"), { recursive: true });
  return home;
}

function makeProject(home: string): { dir: string; file: string } {
  const dir = join(home, "project");
  mkdirSync(join(dir, "src"), { recursive: true });
  const file = join(dir, "src", "app.ts");
  writeFileSync(file, "export const app = 1;\n");
  return { dir, file };
}

/** Import a fresh copy of the plugin module with HOME pointing at `home`. */
async function loadModule(home: string): Promise<any> {
  const prev = process.env.HOME;
  process.env.HOME = home;
  try {
    return await import(`../src/index.ts?plugin-test=${++importSeq}`);
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
  }
}

function startStub(settingsBody: any = {}): Stub {
  const stub: Stub = {
    url: "",
    port: 0,
    calls: [],
    settingsRequests: 0,
    handlers: {},
    settings: () => Response.json(settingsBody),
    stop: () => {},
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (req.method === "GET" && pathname === "/api/settings") {
        stub.settingsRequests++;
        return stub.settings();
      }
      if (req.method === "POST" && pathname === "/tools/call") {
        const body = (await req.json()) as ToolCall;
        stub.calls.push(body);
        const handler = stub.handlers[body.tool];
        if (!handler) return Response.json({ result: `ok:${body.tool}` });
        const out = await handler(body.args);
        return out instanceof Response ? out : Response.json(out);
      }
      return new Response("not found", { status: 404 });
    },
  });
  stub.port = server.port;
  stub.url = `http://127.0.0.1:${server.port}`;
  stub.stop = () => server.stop(true);
  servers.push(stub);
  return stub;
}

function fakeClient(mode: "ok" | "reject" | "throw" = "ok") {
  const logs: Array<{ service: string; level: string; message: string }> = [];
  const client = {
    app: {
      log: (opts: { body: any }) => {
        logs.push(opts.body);
        if (mode === "throw") throw new Error("log exploded");
        if (mode === "reject") return Promise.reject(new Error("log rejected"));
        return Promise.resolve(true);
      },
    },
  };
  return { logs, client: client as any };
}

function pluginInput(client: any, directory: string): any {
  return { client, directory, worktree: directory, project: {}, $: {} };
}

async function waitFor(pred: () => boolean, what: string, timeoutMs = 3000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs)
      throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(2);
  }
}

const eventsOf = (stub: Stub, type: string) =>
  stub.calls
    .filter((c) => c.tool === "cm_log_event" && c.args.eventType === type)
    .map((c) => c.args);
const callsTo = (stub: Stub, tool: string) =>
  stub.calls.filter((c) => c.tool === tool);

let callSeq = 0;
/** Run one tool call through the before/after hooks and return the output. */
async function runTool(
  hooks: any,
  tool: string,
  args: any,
  output: string,
  sessionID = "s1",
): Promise<string> {
  const callID = `call-${++callSeq}`;
  await hooks["tool.execute.before"]({ tool, sessionID, callID }, { args });
  const out = { title: "", output, metadata: {} };
  await hooks["tool.execute.after"]({ tool, sessionID, callID, args }, out);
  return out.output;
}

const ctx = (directory?: string): any => ({
  sessionID: "s1",
  messageID: "m1",
  agent: "build",
  directory,
  abort: new AbortController().signal,
});

// ---------------------------------------------------------------------------
// Server discovery and "not running"
// ---------------------------------------------------------------------------

test("every tool reports NOT_RUNNING when no MCP url is configured", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const mod = await loadModule(home);
  const { logs, client } = fakeClient();
  const hooks = await mod.plugin(pluginInput(client, dir));

  await waitFor(
    () => logs.some((l) => l.message.includes("cm_analyze unavailable")),
    "indexing warning",
  );
  expect(logs[0]).toEqual({
    service: "codenexum",
    level: "info",
    message: `plugin loaded, cwd=${dir}`,
  });
  expect(logs.find((l) => l.message.includes("unavailable"))?.level).toBe(
    "warn",
  );

  const t = hooks.tool;
  const results = await Promise.all([
    t.context_search.execute({ query: "x", n: 1 }, ctx(dir)),
    t.context_related.execute({ symbol: "x", n: 1 }, ctx(dir)),
    t.context_impact.execute({ files: ["a.ts"], n: 1 }, ctx(dir)),
    t.context_stats.execute({}, ctx(dir)),
    t.context_compression.execute({}, ctx(dir)),
    t.context_analyze.execute({}, ctx(dir)),
    t.context_dashboard.execute({}, ctx(dir)),
  ]);
  for (const r of results) {
    expect(r).toContain("CodeNexum app is not running");
  }

  // Hooks degrade to a no-op: default settings, no substitute, no compression.
  const big = "y".repeat(9000);
  expect(await runTool(hooks, "read", { filePath: "src/app.ts" }, big)).toBe(
    big,
  );
  expect(await runTool(hooks, "bash", { command: "npm ls" }, big)).toBe(big);
});

test("MCP url is read from mcp.json (url or port) and malformed config is ignored", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub();
  stub.handlers.cm_dashboard = () => ({ result: "dashboard at /ui" });
  const cfgPath = join(home, ".config", "codenexum", "mcp.json");
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  const dashboard = () => hooks.tool.context_dashboard.execute({}, ctx(dir));

  writeFileSync(cfgPath, JSON.stringify({ url: stub.url }));
  expect(await dashboard()).toBe("dashboard at /ui");

  writeFileSync(cfgPath, JSON.stringify({ port: stub.port }));
  expect(await dashboard()).toBe("dashboard at /ui");

  writeFileSync(cfgPath, "{ not json");
  expect(await dashboard()).toContain("not running");

  // The env var wins over the config file.
  process.env.CODENEXUM_MCP_URL = stub.url;
  expect(await dashboard()).toBe("dashboard at /ui");
  expect(callsTo(stub, "cm_dashboard")).toHaveLength(3);
});

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

test("tools forward their args plus the project directory to the MCP server", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  stub.handlers.cm_search = () => ({ result: "2 hits" });
  stub.handlers.cm_related = () => ({ result: { callers: ["a"], callees: [] } });
  stub.handlers.cm_stats = () => ({ chunks: 12 }); // no `result` wrapper
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  const t = hooks.tool;

  expect(await t.context_search.execute({ query: "auth", n: 5 }, ctx("/p"))).toBe(
    "2 hits",
  );
  expect(callsTo(stub, "cm_search")[0].args).toEqual({
    query: "auth",
    n: 5,
    projectDir: "/p",
  });

  expect(
    await t.context_related.execute({ symbol: "a.ts:foo", n: 3 }, ctx()),
  ).toBe(JSON.stringify({ callers: ["a"], callees: [] }));
  expect(callsTo(stub, "cm_related")[0].args).toEqual({
    symbol: "a.ts:foo",
    n: 3,
    projectDir: "",
  });

  expect(
    await t.context_impact.execute({ files: ["x.ts"], n: 2 }, ctx("/p")),
  ).toBe("ok:cm_impact");
  expect(callsTo(stub, "cm_impact")[0].args).toEqual({
    files: ["x.ts"],
    n: 2,
    projectDir: "/p",
  });

  expect(await t.context_stats.execute({}, ctx())).toBe(
    JSON.stringify({ chunks: 12 }),
  );
  expect(callsTo(stub, "cm_stats")[0].args).toEqual({ projectDir: "" });

  expect(await t.context_compression.execute({}, ctx("/p"))).toBe(
    "ok:cm_compression",
  );
  expect(callsTo(stub, "cm_compression")[0].args).toEqual({ projectDir: "/p" });

  // context_analyze: explicit path > context directory > process.cwd()
  await t.context_analyze.execute({ path: "/explicit" }, ctx("/p"));
  await t.context_analyze.execute({}, ctx("/from-ctx"));
  await t.context_analyze.execute({}, ctx());
  const analyzePaths = callsTo(stub, "cm_analyze")
    .map((c) => c.args.path)
    .filter((p) => p !== dir); // drop the on-load indexing call
  expect(analyzePaths).toEqual(["/explicit", "/from-ctx", process.cwd()]);
});

test("tools return NOT_RUNNING on HTTP errors and unreachable servers", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  stub.handlers.cm_search = () =>
    Response.json({ error: "boom" }, { status: 500 });
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));

  expect(
    await hooks.tool.context_search.execute({ query: "q", n: 1 }, ctx(dir)),
  ).toContain("not running");

  const dead = startStub();
  const deadUrl = dead.url;
  dead.stop();
  process.env.CODENEXUM_MCP_URL = deadUrl;
  expect(await hooks.tool.context_stats.execute({}, ctx(dir))).toContain(
    "not running",
  );
  expect(await hooks.tool.context_dashboard.execute({}, ctx(dir))).toBe(
    "Dashboard unavailable",
  );
});

test("dashboard returns the raw payload when there is no result and fails soft on bad JSON", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));

  stub.handlers.cm_dashboard = () => ({ opened: true });
  expect(await hooks.tool.context_dashboard.execute({}, ctx(dir))).toEqual({
    opened: true,
  });

  stub.handlers.cm_dashboard = () => new Response("<html>", { status: 200 });
  expect(await hooks.tool.context_dashboard.execute({}, ctx(dir))).toBe(
    "Dashboard unavailable",
  );
});

// ---------------------------------------------------------------------------
// Plugin lifecycle and logging
// ---------------------------------------------------------------------------

test("project is indexed once on load and later calls skip re-indexing", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  const mod = await loadModule(home);
  const { logs, client } = fakeClient();
  const hooks = await mod.plugin(pluginInput(client, dir));

  // While the first cm_analyze is still in flight this must not start another.
  await runTool(hooks, "edit", { filePath: "x" }, "done");
  await waitFor(
    () => logs.some((l) => l.message === `indexed project: ${dir}`),
    "indexed log",
  );
  await runTool(hooks, "edit", { filePath: "x" }, "done");

  const analyze = callsTo(stub, "cm_analyze");
  expect(analyze).toHaveLength(1);
  expect(analyze[0].args).toEqual({ path: dir });
});

test("log transport failures (sync throw or rejected promise) never break the plugin", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const mod = await loadModule(home);

  for (const mode of ["throw", "reject"] as const) {
    const { logs, client } = fakeClient(mode);
    const hooks = await mod.plugin(pluginInput(client, dir));
    await hooks.event({ event: { type: "session.created", properties: {} } });
    expect(logs.map((l) => l.message)).toContain("event: session.created");
  }
});

test("before hook ignores incomplete calls and logs project switches", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  stub.handlers.cm_read_snippet = () => ({ result: { result: "S" } });
  const mod = await loadModule(home);
  const hooksA = await mod.plugin(pluginInput(fakeClient().client, dir));
  const otherDir = join(home, "other");
  mkdirSync(otherDir);
  // The second instance takes over the module-wide logger and directory.
  const b = fakeClient();
  await mod.plugin(pluginInput(b.client, otherDir));

  const args = { filePath: "src/app.ts" };
  // Missing tool / callID / args are ignored.
  await hooksA["tool.execute.before"]({ tool: "", callID: "c" }, { args });
  await hooksA["tool.execute.before"]({ tool: "read", callID: "" }, { args });
  await hooksA["tool.execute.before"]({ tool: "read", callID: "c0" }, {});
  expect(b.logs.some((l) => l.message.startsWith("project changed"))).toBe(
    false,
  );
  // c0 was never registered, so its after hook neither substitutes nor fetches.
  const out = { output: "z".repeat(50) };
  await hooksA["tool.execute.after"]({ tool: "read", callID: "c0" }, out);
  expect(out.output).toBe("z".repeat(50));
  expect(callsTo(stub, "cm_read_snippet")).toHaveLength(0);

  // A complete call from instance A after B took over switches the directory.
  await hooksA["tool.execute.before"](
    { tool: "read", callID: "c1", sessionID: "s" },
    { args },
  );
  expect(b.logs.map((l) => l.message)).toContain(`project changed to ${dir}`);
});

test("after hook ignores calls without tool, callID or string output", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  await waitFor(() => callsTo(stub, "cm_analyze").length === 1, "indexing");

  const big = "q".repeat(20000);
  const o1 = { output: big };
  await hooks["tool.execute.after"]({ tool: "", callID: "c" }, o1);
  const o2 = { output: big };
  await hooks["tool.execute.after"]({ tool: "bash", callID: "" }, o2);
  const o3 = { output: { not: "a string" } };
  await hooks["tool.execute.after"]({ tool: "bash", callID: "c" }, o3);
  expect(o1.output).toBe(big);
  expect(o2.output).toBe(big);
  expect(o3.output).toEqual({ not: "a string" });
  expect(stub.settingsRequests).toBe(0);
  expect(callsTo(stub, "cm_compress_output")).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// Read interception, caching, loop detection, turn savings
// ---------------------------------------------------------------------------

test("read is replaced by the indexed snippet, cached, loop-detected and summed per turn", async () => {
  const home = makeHome();
  const { dir, file } = makeProject(home);
  const stub = startStub({ cacheTtlMs: 60_000 });
  process.env.CODENEXUM_MCP_URL = stub.url;
  stub.handlers.cm_read_snippet = () => ({ result: { result: "SNIPPET" } });
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  const native = "x".repeat(500);

  // 1st read: fetched from the index.
  expect(await runTool(hooks, "read", { filePath: "src/app.ts" }, native)).toBe(
    "SNIPPET",
  );
  expect(callsTo(stub, "cm_read_snippet")[0].args).toEqual({
    path: dir,
    filePath: file,
  });

  // 2nd read: served from the cache, no new snippet fetch.
  expect(await runTool(hooks, "read", { filePath: file }, native)).toBe(
    "SNIPPET",
  );
  expect(callsTo(stub, "cm_read_snippet")).toHaveLength(1);

  await waitFor(() => eventsOf(stub, "index_substitute").length === 2, "events");
  const subs = eventsOf(stub, "index_substitute");
  const first = subs.find((e) => !e.meta.cached);
  const second = subs.find((e) => e.meta.cached);
  expect(first.tokensSaved).toBe(Math.round((500 - 7) / 4));
  expect(first.meta).toMatchObject({
    tool: "read",
    path: file,
    nativeChars: 500,
    substituteChars: 7,
    cached: false,
  });
  expect(second.tokensSaved).toBe(first.tokensSaved);
  await waitFor(() => eventsOf(stub, "file_read").length === 2, "file_read");

  // 3rd read of the same file inside the window: loop hint instead of content.
  const third = await runTool(hooks, "read", { filePath: file }, native);
  expect(third).toContain("has been read 3 times");
  await waitFor(() => eventsOf(stub, "loop_detected").length === 1, "loop");
  const loop = eventsOf(stub, "loop_detected")[0];
  expect(loop.meta).toMatchObject({ tool: "read", path: file, count: 3 });
  expect(loop.tokensSaved).toBe(Math.round((500 - third.length) / 4));

  // Session idle flushes the accumulated savings exactly once.
  await hooks.event({ event: { type: "session.idle", properties: {} } });
  await hooks.event({
    event: { type: "session.idle", properties: { sessionID: "s1" } },
  });
  const turn = eventsOf(stub, "turn_savings");
  expect(turn).toHaveLength(1);
  expect(turn[0].projectDir).toBe(dir);
  expect(turn[0].tokensSaved).toBe(
    first.tokensSaved + second.tokensSaved + loop.tokensSaved,
  );
  expect(turn[0].meta).toMatchObject({ sessionID: "s1", toolsIntercepted: 3 });
  await hooks.event({
    event: { type: "session.idle", properties: { sessionID: "s1" } },
  });
  expect(eventsOf(stub, "turn_savings")).toHaveLength(1);

  // The debounced persistent save re-arms on each cache write and, when it
  // fires, writes the cache under $HOME/.config/codenexum.
  expect(saveCallbacks.length).toBeGreaterThanOrEqual(1);
  saveCallbacks.at(-1)!();
  const saved = JSON.parse(
    readFileSync(
      join(home, ".config", "codenexum", "snippet-cache.json"),
      "utf-8",
    ),
  );
  expect(saved[`read:${dir}:${file}`]).toMatchObject({
    output: "SNIPPET",
    filePath: file,
  });
});

test("loop hint is skipped when the native output is already shorter", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub({ cache: false });
  process.env.CODENEXUM_MCP_URL = stub.url;
  stub.handlers.cm_read_snippet = () => ({ result: { result: "S" } });
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));

  for (let i = 0; i < 3; i++) {
    expect(await runTool(hooks, "read", { filePath: "src/app.ts" }, "short!")).toBe(
      "S",
    );
  }
  // cache disabled: every read goes to the index, nothing is scheduled to disk.
  expect(callsTo(stub, "cm_read_snippet")).toHaveLength(3);
  expect(eventsOf(stub, "loop_detected")).toHaveLength(0);
  expect(saveCallbacks).toHaveLength(0);
});

test("cached read is invalidated when the file's mtime moves forward", async () => {
  const home = makeHome();
  const { dir, file } = makeProject(home);
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  let version = 1;
  stub.handlers.cm_read_snippet = () => ({ result: { result: `v${version}` } });
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  const native = "n".repeat(100);

  expect(await runTool(hooks, "read", { filePath: file }, native)).toBe("v1");
  const future = new Date(Date.now() + 60_000);
  utimesSync(file, future, future);
  version = 2;
  expect(await runTool(hooks, "read", { filePath: file }, native)).toBe("v2");
  expect(callsTo(stub, "cm_read_snippet")).toHaveLength(2);
  // Second write re-armed the debounced save, clearing the first timer.
  expect(clearedSaveTimers).toBeGreaterThanOrEqual(1);
});

test("persistent cache on disk is loaded, filtered by age, ttl and mtime", async () => {
  const home = makeHome();
  const { dir, file } = makeProject(home);
  const missing = join(dir, "src", "gone.ts");
  const now = Date.now();
  writeFileSync(
    join(home, ".config", "codenexum", "snippet-cache.json"),
    JSON.stringify({
      "webfetch:https://a.dev/doc": { output: "CACHED-A", ts: now },
      "websearch:stale": { output: "STALE", ts: now - 10 * 60 * 1000 },
      "websearch:ancient": { output: "ANCIENT", ts: now - 48 * 3600 * 1000 },
      "websearch:bad": { output: 42, ts: now },
      "websearch:null": null,
      [`read:${dir}:${missing}`]: {
        output: "GONE-CACHED",
        ts: now,
        filePath: missing,
        mtime: 1,
      },
      [`read:${dir}:${file}`]: {
        output: "OLD-SNIPPET",
        ts: now,
        filePath: file,
        mtime: 0,
      },
    }),
  );
  const stub = startStub({ cacheTtlMs: 5 * 60 * 1000 });
  process.env.CODENEXUM_MCP_URL = stub.url;
  stub.handlers.cm_read_snippet = () => ({ result: { result: "FRESH" } });
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  const long = "L".repeat(300);

  // Fresh entry is a hit.
  expect(
    await runTool(hooks, "webfetch", { url: "https://a.dev/doc" }, long),
  ).toBe("CACHED-A");
  // Older than the ttl / older than 24h / malformed: all misses, so the native
  // output passes through untouched (and gets cached for next time).
  for (const q of ["stale", "ancient", "bad", "null"]) {
    expect(await runTool(hooks, "websearch", { query: q }, long)).toBe(long);
  }
  // A cached read whose file can no longer be stat'ed is still served.
  expect(await runTool(hooks, "read", { filePath: missing }, long)).toBe(
    "GONE-CACHED",
  );
  // A cached read older than the file's mtime is refetched.
  expect(await runTool(hooks, "read", { filePath: file }, long)).toBe("FRESH");
  expect(callsTo(stub, "cm_read_snippet")).toHaveLength(1);

  // A snippet for a file that cannot be stat'ed is cached without an mtime
  // and served from the cache next time.
  const never = join(dir, "src", "never.ts");
  expect(await runTool(hooks, "read", { filePath: never }, long)).toBe("FRESH");
  expect(await runTool(hooks, "read", { filePath: never }, long)).toBe("FRESH");
  expect(callsTo(stub, "cm_read_snippet")).toHaveLength(2);

  // The "stale" query was re-cached with the native output on the miss above.
  expect(
    await runTool(hooks, "websearch", { query: "stale" }, long + "more"),
  ).toBe(long);
});

test("malformed persistent cache file is ignored", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  writeFileSync(join(home, ".config", "codenexum", "snippet-cache.json"), "{{");
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  const long = "w".repeat(200);
  expect(await runTool(hooks, "webfetch", { url: "https://b.dev" }, long)).toBe(
    long,
  );
  expect(
    await runTool(hooks, "webfetch", { url: "https://b.dev" }, long + "!"),
  ).toBe(long);
});

test("persistent save swallows write errors when the config dir is missing", async () => {
  const home = makeHome(false);
  const { dir } = makeProject(home);
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  await runTool(hooks, "websearch", { query: "q" }, "result text");
  expect(saveCallbacks).toHaveLength(1);
  expect(() => saveCallbacks[0]()).not.toThrow();
  expect(existsSync(join(home, ".config"))).toBe(false);
});

// ---------------------------------------------------------------------------
// Grep / glob / bash interception
// ---------------------------------------------------------------------------

test("grep, glob and bash-grep are answered from the search index", async () => {
  const home = makeHome();
  const { dir, file } = makeProject(home);
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  stub.handlers.cm_search_snippet = (args) =>
    args.query === "nohit"
      ? { result: {} }
      : { result: { result: `hits:${args.query}` } };
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  const native = "g".repeat(400);

  expect(await runTool(hooks, "grep", { pattern: "TODO" }, native)).toBe(
    "hits:TODO",
  );
  expect(callsTo(stub, "cm_search_snippet")[0].args).toEqual({
    path: dir,
    query: "TODO",
  });

  expect(await runTool(hooks, "glob", { pattern: "**/*.ts" }, native)).toBe(
    "hits:**/*.ts",
  );

  expect(
    await runTool(hooks, "bash", { command: "rg FIXME src/app.ts" }, native),
  ).toBe("hits:FIXME");
  expect(callsTo(stub, "cm_search_snippet")[2].args).toEqual({
    path: dir,
    query: "FIXME",
    fileFilter: file,
  });

  // Same grep again: cache hit, no extra index query.
  expect(await runTool(hooks, "grep", { pattern: "TODO" }, native)).toBe(
    "hits:TODO",
  );
  expect(callsTo(stub, "cm_search_snippet")).toHaveLength(3);
  await waitFor(
    () => eventsOf(stub, "index_substitute").some((e) => e.meta.cached),
    "cached event",
  );

  // Index has nothing: native output is kept.
  expect(await runTool(hooks, "grep", { pattern: "nohit" }, native)).toBe(
    native,
  );
});

test("a substitute longer than the native output is not used", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub({ autoCompress: false });
  process.env.CODENEXUM_MCP_URL = stub.url;
  stub.handlers.cm_search_snippet = () => ({
    result: { result: "a much longer index answer than the native one" },
  });
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  expect(await runTool(hooks, "grep", { pattern: "x" }, "tiny")).toBe("tiny");
  expect(eventsOf(stub, "index_substitute")).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

test("settings from the server are sanitized and cached", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub({
    cacheMaxEntries: 0.6, // rounds to 1
    compressThreshold: -1, // rejected, default 8000 kept
    cacheTtlMs: "soon", // rejected
    readInterception: false,
    autoCompress: "maybe", // rejected, default true kept
    grepInterception: false,
    autoCompress: true,
    cache: true,
    turnSavingsLog: false,
    persistentCache: false,
  });
  process.env.CODENEXUM_MCP_URL = stub.url;
  stub.handlers.cm_compress_output = () => ({ result: { result: "C" } });
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  const long = "s".repeat(300);

  // cacheMaxEntries=1: caching B evicts A.
  await runTool(hooks, "webfetch", { url: "https://a" }, "A-native");
  await runTool(hooks, "webfetch", { url: "https://b" }, "B-native");
  expect(await runTool(hooks, "webfetch", { url: "https://b" }, long)).toBe(
    "B-native",
  );
  expect(await runTool(hooks, "webfetch", { url: "https://a" }, long)).toBe(
    long,
  );

  // grep/readInterception=false: neither is routed to the index.
  expect(await runTool(hooks, "grep", { pattern: "x" }, long)).toBe(long);
  expect(await runTool(hooks, "read", { filePath: "src/app.ts" }, long)).toBe(
    long,
  );
  expect(callsTo(stub, "cm_search_snippet")).toHaveLength(0);
  expect(callsTo(stub, "cm_read_snippet")).toHaveLength(0);

  // compressThreshold stayed at 8000: 300 chars is not compressed...
  expect(await runTool(hooks, "bash", { command: "npm ls" }, long)).toBe(long);
  // ...but 9000 chars is.
  expect(
    await runTool(hooks, "bash", { command: "npm ls" }, "s".repeat(9000)),
  ).toBe("C");

  // turnSavingsLog=false: nothing to flush.
  await hooks.event({
    event: { type: "session.idle", properties: { sessionID: "s1" } },
  });
  expect(eventsOf(stub, "turn_savings")).toHaveLength(0);

  // Settings were fetched once and then served from memory.
  expect(stub.settingsRequests).toBe(1);
});

test("settings fall back to defaults on HTTP errors and invalid JSON", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  stub.handlers.cm_compress_output = () => ({ result: { result: "C" } });
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  const mid = "m".repeat(5000);
  const big = "m".repeat(9000);

  stub.settings = () => new Response("nope", { status: 503 });
  expect(await runTool(hooks, "bash", { command: "npm i" }, mid)).toBe(mid);
  expect(await runTool(hooks, "bash", { command: "npm i" }, big)).toBe("C");

  stub.settings = () => new Response("{oops", { status: 200 });
  expect(await runTool(hooks, "bash", { command: "npm i" }, mid)).toBe(mid);
  expect(await runTool(hooks, "bash", { command: "npm i" }, big)).toBe("C");

  // Failed fetches are not cached, so every hook asked again.
  expect(stub.settingsRequests).toBe(8);
});

// ---------------------------------------------------------------------------
// Compression
// ---------------------------------------------------------------------------

test("large outputs of compressible tools are compressed through the server", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub({ compressThreshold: 100 });
  process.env.CODENEXUM_MCP_URL = stub.url;
  let compressed = "COMPRESSED";
  stub.handlers.cm_compress_output = () => ({ result: { result: compressed } });
  stub.handlers.cm_read_snippet = () => ({ result: {} }); // index miss
  const mod = await loadModule(home);
  const hooks = await mod.plugin(pluginInput(fakeClient().client, dir));
  const big = "b".repeat(1000);

  // Generic compressible tool, including bash*/sh* prefixed ids.
  expect(await runTool(hooks, "npm", {}, big, "s2")).toBe("COMPRESSED");
  expect(await runTool(hooks, "bash_exec", {}, big, "s2")).toBe("COMPRESSED");
  expect(await runTool(hooks, "shellx", {}, big, "s2")).toBe("COMPRESSED");
  expect(callsTo(stub, "cm_compress_output")[0].args).toEqual({
    toolID: "npm",
    output: big,
  });

  // Read that missed the index falls back to compression.
  expect(await runTool(hooks, "read", { filePath: "src/app.ts" }, big, "s2")).toBe(
    "COMPRESSED",
  );
  await waitFor(() => eventsOf(stub, "compression").length === 4, "compression");
  const byTool = Object.fromEntries(
    eventsOf(stub, "compression").map((e) => [e.meta.tool, e]),
  );
  expect(byTool.npm.meta.interceptSource).toBe("generic");
  expect(byTool.bash_exec.meta.interceptSource).toBe("generic");
  expect(byTool.shellx.meta.interceptSource).toBe("generic");
  expect(byTool.read.meta.interceptSource).toBe("read-grep-fallback");
  expect(byTool.npm).toMatchObject({
    projectDir: dir,
    tokensSaved: Math.round((1000 - 10) / 4),
    meta: { tool: "npm", nativeChars: 1000, compressedChars: 10 },
  });

  // Non-compressible tool, short output, or a "compressed" result that is
  // not smaller: output stays as is.
  const before = callsTo(stub, "cm_compress_output").length;
  expect(await runTool(hooks, "edit", {}, big, "s2")).toBe(big);
  expect(await runTool(hooks, "npm", {}, "short", "s2")).toBe("short");
  expect(callsTo(stub, "cm_compress_output")).toHaveLength(before);
  compressed = "c".repeat(2000);
  expect(await runTool(hooks, "npm", {}, big, "s2")).toBe(big);

  await hooks.event({
    event: { type: "session.idle", properties: { sessionID: "s2" } },
  });
  const turn = eventsOf(stub, "turn_savings");
  expect(turn).toHaveLength(1);
  expect(turn[0].meta.toolsIntercepted).toBe(4);
});

test("errors inside the after hook are caught and logged as warnings", async () => {
  const home = makeHome();
  const { dir } = makeProject(home);
  const stub = startStub();
  process.env.CODENEXUM_MCP_URL = stub.url;
  const mod = await loadModule(home);
  const { logs, client } = fakeClient();
  const hooks = await mod.plugin(pluginInput(client, dir));

  // Make the debounced-save scheduling blow up during cacheSet.
  globalThis.setTimeout = ((fn: any, ms?: number) => {
    if (ms === 5000) throw new Error("timer broke");
    return realSetTimeout(fn, ms);
  }) as any;
  const out = await runTool(hooks, "websearch", { query: "q" }, "native");
  expect(out).toBe("native");
  const warn = logs.find((l) => l.message.startsWith("tool.execute.after failed"));
  expect(warn).toEqual({
    service: "codenexum",
    level: "warn",
    message: "tool.execute.after failed: timer broke",
  });
});
