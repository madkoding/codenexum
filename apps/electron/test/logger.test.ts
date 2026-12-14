import { test, expect, spyOn, afterEach } from "bun:test";
import { createLogger, setLogLevel, type LogLevel } from "../src/mcp/logger";

const DEFAULT_LEVEL: LogLevel =
  (process.env.CODENEXUM_LOG_LEVEL as LogLevel) || "info";

afterEach(() => {
  setLogLevel(DEFAULT_LEVEL);
});

function capture(fn: () => void): { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out.push(a.join(" "));
  });
  const errSpy = spyOn(console, "error").mockImplementation(
    (...a: unknown[]) => {
      err.push(a.join(" "));
    },
  );
  try {
    fn();
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { out, err };
}

test("setLogLevel debug enables debug output", () => {
  setLogLevel("debug");
  const log = createLogger("scope");
  const { out, err } = capture(() => log.debug("hello", { n: 1, s: "x" }));
  expect(err).toEqual([]);
  expect(out.length).toBe(1);
  expect(out[0]).toMatch(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\] \[DBG\] \[scope\] hello n=1 s=x$/);
});

test("setLogLevel error suppresses lower levels", () => {
  setLogLevel("error");
  const log = createLogger("scope");
  const { out, err } = capture(() => {
    log.debug("d");
    log.info("i");
    log.warn("w");
    log.error("e", {});
  });
  expect(out).toEqual([]);
  expect(err.length).toBe(1);
  expect(err[0]).toMatch(/\[ERR\] \[scope\] e$/);
});

test("setLogLevel warn routes warnings to stderr and child scopes nest", () => {
  setLogLevel("warn");
  const child = createLogger("root").child("sub");
  const { out, err } = capture(() => {
    child.info("hidden");
    child.warn("careful", { obj: { a: 1 } });
  });
  expect(out).toEqual([]);
  expect(err.length).toBe(1);
  expect(err[0]).toContain('[WRN] [root/sub] careful obj={"a":1}');
});

test("setLogLevel info logs info to stdout but not debug", () => {
  setLogLevel("info");
  const log = createLogger("app");
  const { out, err } = capture(() => {
    log.debug("nope");
    log.info("yes");
  });
  expect(err).toEqual([]);
  expect(out.length).toBe(1);
  expect(out[0]).toContain("[INF] [app] yes");
});
