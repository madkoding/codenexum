import { test, expect } from "bun:test";
import { detectCandidate } from "../src/index";

const PROJECT = "/Users/test/project";
const SETTINGS = {
  readInterception: true,
  grepInterception: true,
  autoCompress: true,
  cache: true,
  turnSavingsLog: true,
  persistentCache: true,
  compressThreshold: 8000,
  cacheTtlMs: 300000,
  cacheMaxEntries: 200,
};

const bash = (command: string, settings = SETTINGS) =>
  detectCandidate("bash", { command }, PROJECT, settings);

test("empty project directory never yields a candidate", () => {
  expect(detectCandidate("read", { filePath: "/a.ts" }, "", SETTINGS)).toBeNull();
});

test("read resolves a relative `path` argument against the project", () => {
  const c = detectCandidate("read", { path: "src/a.ts" }, PROJECT, SETTINGS);
  expect(c).toEqual({
    tool: "read",
    path: "/Users/test/project/src/a.ts",
    projectDir: PROJECT,
  });
});

test("grep and glob need a pattern; glob also accepts `glob`", () => {
  expect(detectCandidate("grep", {}, PROJECT, SETTINGS)).toBeNull();
  expect(detectCandidate("grep", { query: "q" }, PROJECT, SETTINGS)?.query).toBe(
    "q",
  );
  expect(detectCandidate("glob", { glob: "**/*.rs" }, PROJECT, SETTINGS)).toEqual(
    { tool: "glob", query: "**/*.rs", projectDir: PROJECT },
  );
  expect(detectCandidate("glob", {}, PROJECT, SETTINGS)).toBeNull();
  expect(
    detectCandidate("glob", { pattern: "*" }, PROJECT, {
      ...SETTINGS,
      grepInterception: false,
    }),
  ).toBeNull();
});

test("web tools accept their argument aliases", () => {
  expect(
    detectCandidate("webfetch", { link: "https://x.dev" }, PROJECT, SETTINGS)
      ?.path,
  ).toBe("https://x.dev");
  expect(
    detectCandidate("websearch", { term: "bun" }, PROJECT, SETTINGS)?.query,
  ).toBe("bun");
  expect(
    detectCandidate("websearch", { q: "zod" }, PROJECT, SETTINGS)?.query,
  ).toBe("zod");
  expect(detectCandidate("websearch", {}, PROJECT, SETTINGS)).toBeNull();
});

test("shell aliases and the `cmd` argument are recognised; empty commands ignored", () => {
  for (const shell of ["sh", "zsh", "fish", "shell"]) {
    expect(
      detectCandidate(shell, { cmd: "cat src/a.ts" }, PROJECT, SETTINGS)?.path,
    ).toBe("/Users/test/project/src/a.ts");
  }
  expect(bash("   ")).toBeNull();
  expect(detectCandidate("bash", {}, PROJECT, SETTINGS)).toBeNull();
});

test("bash read commands honour quotes, tabs, flags and numeric arguments", () => {
  expect(bash('cat "src/my file.ts"')?.path).toBe(
    "/Users/test/project/src/my file.ts",
  );
  expect(bash("bat 'docs/it''s.md'")?.path).toBe(
    "/Users/test/project/docs/its.md",
  );
  expect(bash("wc -l\tsrc/a.ts")?.path).toBe("/Users/test/project/src/a.ts");
  expect(bash("head -n 20 src/a.ts")?.path).toBe(
    "/Users/test/project/src/a.ts",
  );
  // "-5" is a numeric operand, not a flag, and is not a path.
  expect(bash("tail -5 app.log")?.path).toBe("/Users/test/project/app.log");
});

test("bash read commands recognise every path shape and reject outside paths", () => {
  expect(bash("cat /Users/test/project/Makefile")?.path).toBe(
    "/Users/test/project/Makefile",
  );
  expect(bash("cat ./Makefile")?.path).toBe("/Users/test/project/Makefile");
  expect(bash("cat src/Makefile")?.path).toBe("/Users/test/project/src/Makefile");
  expect(bash("cat ../elsewhere/Makefile")).toBeNull();
  expect(bash("cat /etc/hosts")).toBeNull();
  expect(bash("cat Makefile")).toBeNull(); // bare word: not path-like
  expect(
    bash("cat src/a.ts", { ...SETTINGS, readInterception: false }),
  ).toBeNull();
});

test("bash grep-family commands need a pattern and a file inside the project", () => {
  expect(bash("rg -n TODO src/a.ts")).toEqual({
    tool: "bash-grep",
    path: "/Users/test/project/src/a.ts",
    query: "TODO",
    projectDir: PROJECT,
  });
  expect(bash("grep TODO")).toBeNull();
  expect(bash("grep -- -1 src/a.ts")).toBeNull(); // pattern looks like a flag
  expect(bash("ag TODO /etc/hosts")).toBeNull();
  expect(
    bash("rg TODO src/a.ts", { ...SETTINGS, grepInterception: false }),
  ).toBeNull();
});

test("git grep maps to bash-grep on the given file", () => {
  expect(bash("git grep TODO -- src/a.ts")).toEqual({
    tool: "bash-grep",
    path: "/Users/test/project/src/a.ts",
    query: "TODO",
    projectDir: PROJECT,
  });
  expect(bash("git grep TODO")).toBeNull();
  expect(bash("git grep TODO /etc/hosts")).toBeNull();
  expect(
    bash("git grep TODO src/a.ts", { ...SETTINGS, grepInterception: false }),
  ).toBeNull();
});

test("git show/diff/log of a file map to bash-read", () => {
  expect(bash("git show HEAD:src/a.ts")).toEqual({
    tool: "bash-read",
    path: "/Users/test/project/src/a.ts",
    projectDir: PROJECT,
  });
  expect(bash("git diff src/a.ts")?.path).toBe("/Users/test/project/src/a.ts");
  expect(bash("git log -- src/a.ts")?.path).toBe("/Users/test/project/src/a.ts");
  expect(bash("git show HEAD:README")).toBeNull(); // rev:path without a path shape
  expect(bash("git show HEAD:../x.ts")).toBeNull(); // outside project
  expect(bash("git show HEAD")).toBeNull();
  expect(
    bash("git show HEAD:src/a.ts", { ...SETTINGS, readInterception: false }),
  ).toBeNull();
});

test("jq with a filter and a file maps to bash-grep", () => {
  expect(bash("jq .name package.json")).toEqual({
    tool: "bash-grep",
    path: "/Users/test/project/package.json",
    query: ".name",
    projectDir: PROJECT,
  });
  expect(bash("jq .name")).toBeNull();
  expect(bash("jq .name /etc/x.json")).toBeNull();
  expect(
    bash("jq .name package.json", { ...SETTINGS, grepInterception: false }),
  ).toBeNull();
});
