import { test, expect } from "bun:test";
import { ConversationContext } from "../src/context";

test("ConversationContext collects user terms", () => {
  process.env.CODENEXUM_SMART_READ = "1";
  const ctx = new ConversationContext();
  ctx.addUserText("how does the authenticate function work?");
  const terms = ctx.getTerms();
  expect(terms).toContain("authenticate");
  expect(terms).toContain("function");
  delete process.env.CODENEXUM_SMART_READ;
});

test("ConversationContext is disabled by default", () => {
  delete process.env.CODENEXUM_SMART_READ;
  const ctx = new ConversationContext();
  ctx.addUserText("how does login work");
  expect(ctx.getTerms()).toEqual([]);
});

test("ConversationContext keeps only recent terms", () => {
  process.env.CODENEXUM_SMART_READ = "1";
  const ctx = new ConversationContext();
  ctx.addUserText("a b c d e f g h i j k l m n o p");
  const terms = ctx.getTerms();
  expect(terms.length).toBeLessThanOrEqual(10);
  delete process.env.CODENEXUM_SMART_READ;
});

test("ConversationContext trims to the most recent maxTerms terms", () => {
  const prev = process.env.CODENEXUM_SMART_READ;
  process.env.CODENEXUM_SMART_READ = "1";
  try {
    const ctx = new ConversationContext(3);
    ctx.addUserText("alpha bravo charlie");
    ctx.addUserText("delta echo");
    // Window of 3: the oldest two terms fall out.
    expect(ctx.getTerms()).toEqual(["charlie", "delta", "echo"]);
  } finally {
    if (prev === undefined) delete process.env.CODENEXUM_SMART_READ;
    else process.env.CODENEXUM_SMART_READ = prev;
  }
});

test("ConversationContext.getTerms de-duplicates repeated terms", () => {
  const prev = process.env.CODENEXUM_SMART_READ;
  process.env.CODENEXUM_SMART_READ = "1";
  try {
    const ctx = new ConversationContext();
    ctx.addUserText("login login LOGIN token");
    expect(ctx.getTerms()).toEqual(["login", "token"]);
  } finally {
    if (prev === undefined) delete process.env.CODENEXUM_SMART_READ;
    else process.env.CODENEXUM_SMART_READ = prev;
  }
});

test("ConversationContext.clear forgets all collected terms", () => {
  const prev = process.env.CODENEXUM_SMART_READ;
  process.env.CODENEXUM_SMART_READ = "1";
  try {
    const ctx = new ConversationContext();
    ctx.addUserText("refresh session cookie");
    expect(ctx.getTerms().length).toBe(3);
    ctx.clear();
    expect(ctx.getTerms()).toEqual([]);
    ctx.addUserText("database");
    expect(ctx.getTerms()).toEqual(["database"]);
  } finally {
    if (prev === undefined) delete process.env.CODENEXUM_SMART_READ;
    else process.env.CODENEXUM_SMART_READ = prev;
  }
});
