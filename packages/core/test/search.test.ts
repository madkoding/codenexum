import { test, expect } from "bun:test";
import { parseQuery, buildSearchQuery } from "../src/search";

test("parseQuery lowercases plain terms and keeps the raw query", () => {
  const q = parseQuery("Handle AUTH");
  expect(q.raw).toBe("Handle AUTH");
  expect(q.terms).toEqual(["handle", "auth"]);
  expect(q.filters).toEqual({});
});

test("parseQuery drops terms shorter than two characters", () => {
  expect(parseQuery("a ab x abc").terms).toEqual(["ab", "abc"]);
});

test("parseQuery extracts type, file and lang filters case-insensitively", () => {
  const q = parseQuery("login TYPE:Function file:src/Auth.ts Lang:TypeScript");
  expect(q.terms).toEqual(["login"]);
  expect(q.filters).toEqual({
    type: "function",
    file: "src/auth.ts",
    lang: "typescript",
  });
});

test("parseQuery keeps quoted phrases together and strips the quotes", () => {
  const q = parseQuery(`"user service" 'token refresh' plain`);
  expect(q.terms).toEqual(["user service", "token refresh", "plain"]);
});

test("parseQuery strips quotes from filter values", () => {
  expect(parseQuery(`file:"src/my dir/a.ts"`).filters.file).toBe(
    "src/my dir/a.ts",
  );
  expect(parseQuery(`lang:'Go'`).filters.lang).toBe("go");
});

test("parseQuery returns no terms for an empty or blank query", () => {
  expect(parseQuery("")).toEqual({ raw: "", terms: [], filters: {} });
  expect(parseQuery("   ").terms).toEqual([]);
});

test("buildSearchQuery ORs quoted terms together", () => {
  expect(buildSearchQuery(parseQuery("auth token"))).toBe(
    `"auth" OR "token"`,
  );
});

test("buildSearchQuery adds a valid type filter as an extra term", () => {
  expect(buildSearchQuery(parseQuery("auth type:class"))).toBe(
    `"auth" OR "class"`,
  );
});

test("buildSearchQuery ignores an unknown type filter", () => {
  expect(buildSearchQuery(parseQuery("auth type:banana"))).toBe(`"auth"`);
});

test("buildSearchQuery uses the type filter alone when there are no terms", () => {
  expect(buildSearchQuery(parseQuery("type:interface"))).toBe(`"interface"`);
});

test("buildSearchQuery returns an empty string when nothing is searchable", () => {
  expect(buildSearchQuery(parseQuery(""))).toBe("");
  expect(buildSearchQuery(parseQuery("file:src/a.ts"))).toBe("");
});
