import { test, expect } from "bun:test";
import {
  compressToolOutput,
  compressToolOutputSemantic,
  getSemanticCompressionSaved,
} from "../src/mcp/compress";

test("compressToolOutput respects per-tool max lines", () => {
  const output = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  process.env.CODENEXUM_MAX_LINES_READ = "10";
  const r = compressToolOutput("read", output);
  expect(r.output).toContain("90 lines omitted");
  delete process.env.CODENEXUM_MAX_LINES_READ;
});

test("compressToolOutput falls back to default", () => {
  const output = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const r = compressToolOutput("bash", output);
  expect(r.output).toContain("70 lines omitted");
});

test("compressToolOutput semantically compresses test output", () => {
  const output = [
    "PASS src/a.test.ts",
    "PASS src/b.test.ts",
    "FAIL src/c.test.ts > should work",
    "AssertionError: expected 1 to be 2",
    "    at line 42",
    "    at line 43",
    "Tests: 2 passed, 1 failed",
  ].join("\n");
  const r = compressToolOutput("test", output);
  expect(r.output).toContain("2 passed");
  expect(r.output).toContain("1 failed");
  expect(r.output).toContain("src/c.test.ts");
});

test("compressToolOutput returns empty for empty input", () => {
  const r = compressToolOutput("read", "");
  expect(r.output).toBe("");
});

test("compressToolOutput returns original if under limit", () => {
  const output = "short output";
  const r = compressToolOutput("read", output);
  expect(r.output).toBe(output);
});

test("getSemanticCompressionSaved returns 0 initially", () => {
  expect(getSemanticCompressionSaved()).toBe(0);
});

// --- additional coverage: preprocessors, char cap, semantic compression ---

test("compressToolOutput strips ANSI escape codes", () => {
  const output = "\x1b[31mred\x1b[0m text\n\x1b]0;title\x07plain";
  const r = compressToolOutput("read", output);
  expect(r.output).toBe("red text\nplain");
  expect(r.method).toBe("combined");
  expect(r.originalLen).toBe(output.length);
  expect(r.compressedLen).toBe("red text\nplain".length);
});

test("compressToolOutput keeps ANSI codes when ansi option is false", () => {
  const output = "\x1b[31mred\x1b[0m";
  const r = compressToolOutput("read", output, { ansi: false });
  expect(r.output).toBe(output);
  expect(r.method).toBe("none");
});

test("compressToolOutput collapses runs of repeated lines", () => {
  const output = ["start", "dup", "dup", "dup", "dup", "end"].join("\n");
  const r = compressToolOutput("read", output);
  expect(r.output).toBe(["start", "dup (x4)", "end"].join("\n"));
  expect(r.method).toBe("combined");
  expect(r.compressedLen).toBeLessThan(r.originalLen);
});

test("compressToolOutput leaves short repeated runs alone", () => {
  const output = ["a", "b", "b", "c", "d"].join("\n");
  const r = compressToolOutput("read", output);
  expect(r.output).toBe(output);
  expect(r.method).toBe("none");
});

test("compressToolOutput skips dedupe when disabled", () => {
  const output = ["x", "x", "x", "x", "x"].join("\n");
  const r = compressToolOutput("read", output, { dedupe: false });
  expect(r.output).toBe(output);
  expect(r.method).toBe("none");
});

test("compressToolOutput trims indentation from stack frames", () => {
  const output = ["Error: boom", "    at foo (a.ts:1:1)"].join("\n");
  const r = compressToolOutput("bash", output);
  expect(r.output).toBe(["Error: boom", "at foo (a.ts:1:1)"].join("\n"));
  expect(r.method).toBe("combined");
  const kept = compressToolOutput("bash", output, { stack: false });
  expect(kept.output).toBe(output);
});

test("compressToolOutput combines preprocessing with line truncation", () => {
  const lines = Array.from({ length: 40 }, (_, i) => `\x1b[1mline ${i}\x1b[0m`);
  const r = compressToolOutput("bash", lines.join("\n"));
  expect(r.method).toBe("combined");
  expect(r.output).toContain("line 29");
  expect(r.output).not.toContain("line 30");
  expect(r.output).toContain("10 lines omitted");
  expect(r.output).not.toContain("\x1b[");
  expect(r.tokensSaved).toBeGreaterThan(0);
});

test("compressToolOutput caps output by characters", () => {
  const output = "x".repeat(13_000);
  const r = compressToolOutput("read", output);
  expect(r.method).toBe("truncate");
  expect(r.output.startsWith("x".repeat(12_000))).toBe(true);
  expect(r.output).toContain("1000 chars omitted");
  expect(r.compressedLen).toBe(r.output.length);
  expect(r.tokensSaved).toBe(Math.round((r.originalLen - r.compressedLen) / 4));
});

test("compressToolOutput ignores invalid max-lines env override", () => {
  const output = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  process.env.CODENEXUM_MAX_LINES_READ = "nope";
  try {
    const r = compressToolOutput("read", output);
    expect(r.output).toContain("75 lines omitted");
  } finally {
    delete process.env.CODENEXUM_MAX_LINES_READ;
  }
});

test("compressToolOutput uses 30-line default for unknown tools", () => {
  const output = Array.from({ length: 35 }, (_, i) => `l${i}`).join("\n");
  const r = compressToolOutput("unknown-tool", output);
  expect(r.output).toContain("5 lines omitted");
});

test("compressToolOutputSemantic summarizes bash test output", () => {
  const before = getSemanticCompressionSaved();
  const output = [
    ...Array.from({ length: 20 }, (_, i) => `verbose progress line ${i}`),
    "ok 3 passed",
    "1 failed",
    "2 skipped",
    "4 errors",
    "TypeError: boom",
    "",
  ].join("\n");
  const r = compressToolOutputSemantic("bash", output);
  expect(r.method).toBe("semantic");
  expect(r.output.startsWith(
    "[semantic compress] Tests: 3 passed, 1 failed, 2 skipped, 4 error",
  )).toBe(true);
  expect(r.output).toContain("Failure types:");
  expect(r.output).toContain("- boom: 1x");
  expect(r.originalLen).toBe(output.length);
  expect(r.compressedLen).toBe(r.output.length);
  expect(r.tokensSaved).toBe(Math.round((r.originalLen - r.compressedLen) / 4));
  expect(getSemanticCompressionSaved()).toBe(
    before + (r.originalLen - r.compressedLen),
  );
});

test("compressToolOutputSemantic reports overflow of error types", () => {
  const output = [
    "10 passed",
    "FAIL: alpha",
    "FAIL: beta",
    "FAIL: gamma",
    "FAIL: delta",
    "FAIL: epsilon",
    "FAIL: zeta",
    "FAIL: RangeError: out of range",
    "FAIL: RangeError: again",
    "FAIL: :no type",
  ].join("\n");
  for (const tool of ["test", "jest", "vitest", "pytest", "sh", "zsh", "fish", "shell"]) {
    const r = compressToolOutputSemantic(tool, output);
    expect(r.method).toBe("semantic");
    expect(r.output).toContain("Tests: 10 passed");
    expect(r.output).toContain("- RangeError: 2x");
    expect(r.output).toContain("... (3 more error types)");
  }
});

test("compressToolOutputSemantic omits failure types when none match", () => {
  const r = compressToolOutputSemantic("bash", "a\nb\n5 passed");
  expect(r.output).toBe("[semantic compress] Tests: 5 passed");
});

test("compressToolOutputSemantic falls back without test counters", () => {
  const output = "one\ntwo\nthree";
  const r = compressToolOutputSemantic("bash", output);
  expect(r.method).toBe("none");
  expect(r.output).toBe(output);
});

test("compressToolOutputSemantic falls back when all lines are blank", () => {
  const r = compressToolOutputSemantic("bash", "\n  \n");
  expect(r.method).toBe("none");
});

test("compressToolOutputSemantic falls back for short output", () => {
  const r = compressToolOutputSemantic("bash", "1 passed\ndone");
  expect(r.method).toBe("none");
  expect(r.output).toBe("1 passed\ndone");
});

test("compressToolOutputSemantic falls back for tools without a summarizer", () => {
  const output = Array.from({ length: 40 }, (_, i) => `row ${i}`).join("\n");
  const r = compressToolOutputSemantic("read", output);
  expect(r.method).toBe("truncate");
  expect(r.output).toContain("15 lines omitted");
});

test("compressToolOutputSemantic summarizes grep matches", () => {
  const output = ["a.ts:1:foo", "b.ts:2:foo", "a.ts:9:foo"].join("\n");
  for (const tool of ["grep", "rg"]) {
    const r = compressToolOutputSemantic(tool, output);
    expect(r.method).toBe("semantic");
    expect(r.output).toBe("[semantic compress] grep: 3 matches in 2 files");
  }
});

test("compressToolOutputSemantic falls back for grep output without files", () => {
  const output = "no\nfile\nprefixes";
  const r = compressToolOutputSemantic("grep", output);
  expect(r.method).toBe("none");
  expect(r.output).toBe(output);
});

test("compressToolOutputSemantic counts glob/find/fd results", () => {
  const output = "src/a.ts\n\nsrc/b.ts\nsrc/c.ts\n";
  for (const tool of ["glob", "find", "fd"]) {
    const r = compressToolOutputSemantic(tool, output);
    expect(r.method).toBe("semantic");
    expect(r.output).toBe("[semantic compress] 3 files");
  }
});

test("compressToolOutputSemantic falls back for empty glob output", () => {
  const r = compressToolOutputSemantic("glob", "\n \n");
  expect(r.method).toBe("none");
});

test("compressToolOutputSemantic honours ansi: false", () => {
  const output = "\x1b[32m2 passed\x1b[0m\nx\ny";
  const stripped = compressToolOutputSemantic("bash", output);
  expect(stripped.output).toBe("[semantic compress] Tests: 2 passed");
  const raw = compressToolOutputSemantic("glob", output, { ansi: false });
  expect(raw.output).toBe("[semantic compress] 3 files");
});
