import { test, expect } from "bun:test";
import { lineOf, createLineResolver } from "../src/parsers/common";

const src = "first\nsecond\n\nfourth";

test("lineOf counts 1-based lines up to a character offset", () => {
  expect(lineOf(src, 0)).toBe(1);
  expect(lineOf(src, 5)).toBe(1); // the "\n" ending line 1
  expect(lineOf(src, 6)).toBe(2); // "s" of "second"
  expect(lineOf(src, 13)).toBe(3); // the empty line
  expect(lineOf(src, src.indexOf("fourth"))).toBe(4);
});

test("lineOf agrees with createLineResolver for every offset", () => {
  const { lineOf: fast } = createLineResolver(src);
  for (let i = 0; i <= src.length; i++) {
    expect(lineOf(src, i)).toBe(fast(i));
  }
});
