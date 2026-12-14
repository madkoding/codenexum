import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseSymbolRef, resolvePossibleFile } from "../src/resolve";

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "codenexum-resolve-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "auth.ts"), "export function login() {}\n");
  writeFileSync(join(root, "util.py"), "def helper():\n  pass\n");
  // Both .ts and .js exist: .ts must win because it comes first.
  writeFileSync(join(root, "both.ts"), "");
  writeFileSync(join(root, "both.js"), "");
  writeFileSync(join(root, "odd:name.ts"), "");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

test("parseSymbolRef resolves a relative file:symbol against the project root", () => {
  expect(parseSymbolRef("src/auth.ts:login", root)).toEqual({
    file: join(root, "src", "auth.ts"),
    name: "login",
  });
});

test("parseSymbolRef trims surrounding whitespace", () => {
  expect(parseSymbolRef("  src/auth.ts:login \n", root)).toEqual({
    file: join(root, "src", "auth.ts"),
    name: "login",
  });
});

test("parseSymbolRef keeps an absolute file path as-is", () => {
  const abs = join(root, "src", "auth.ts");
  expect(parseSymbolRef(`${abs}:login`, "/some/other/root")).toEqual({
    file: abs,
    name: "login",
  });
});

test("parseSymbolRef splits on the last colon, so file names may contain colons", () => {
  expect(parseSymbolRef("odd:name.ts:run", root)).toEqual({
    file: join(root, "odd:name.ts"),
    name: "run",
  });
});

test("parseSymbolRef returns null for a file that does not exist", () => {
  expect(parseSymbolRef("src/missing.ts:login", root)).toBeNull();
});

test("parseSymbolRef returns null for a bare symbol name", () => {
  expect(parseSymbolRef("login", root)).toBeNull();
});

test("parseSymbolRef returns null for empty input or empty parts", () => {
  expect(parseSymbolRef("", root)).toBeNull();
  expect(parseSymbolRef("   ", root)).toBeNull();
  expect(parseSymbolRef(":login", root)).toBeNull();
  expect(parseSymbolRef("src/auth.ts:", root)).toBeNull();
});

test("resolvePossibleFile finds a file by trying known extensions", () => {
  expect(resolvePossibleFile(root, "util")).toBe(join(root, "util.py"));
  expect(resolvePossibleFile(root, "src/auth")).toBe(
    join(root, "src", "auth.ts"),
  );
});

test("resolvePossibleFile prefers .ts over later extensions", () => {
  expect(resolvePossibleFile(root, "both")).toBe(join(root, "both.ts"));
});

test("resolvePossibleFile returns null when no candidate exists", () => {
  expect(resolvePossibleFile(root, "nothing-here")).toBeNull();
});
